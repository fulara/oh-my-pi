//! Cross-platform process tree management.

use std::{
	collections::{HashMap, HashSet},
	time::Duration,
};

use anyhow::Result;
/// Current state of a process reference.
///
/// Defined in `omp-builtins` alongside the process-table snapshots its process
/// builtins read, and re-exported here so this module — and `omp-natives`
/// through it — keeps one status type for both concerns.
pub use omp_builtins::ProcessStatus;

use crate::cancel::CancelToken;

#[cfg(target_os = "linux")]
mod platform {
	use std::{
		collections::HashSet,
		fs, io,
		os::fd::{AsFd, AsRawFd, OwnedFd},
		path::PathBuf,
		sync::{Arc, LazyLock},
	};

	use omp_builtins::proc_sys as sys;

	use super::ProcessStatus;

	/// Stable Linux process reference backed by a pidfd.
	#[derive(Clone)]
	pub struct Process {
		pid:        i32,
		pidfd:      Arc<OwnedFd>,
		start_time: u64,
		boot_id:    &'static str,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let pidfd = Arc::new(sys::open_pidfd(pid)?);
			let start_time = sys::start_time(pid)?;
			static BOOT_ID: LazyLock<Option<String>> = LazyLock::new(|| {
				fs::read_to_string("/proc/sys/kernel/random/boot_id")
					.ok()
					.map(|id| id.trim().to_owned())
					.filter(|id| !id.is_empty())
			});
			let boot_id = BOOT_ID.as_deref()?;
			let process = Self { pid, pidfd, start_time, boot_id };
			process.live_identity().then_some(process)
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub fn identity(&self) -> String {
			format!("linux:{}:{}:{}", self.boot_id, self.pid, self.start_time)
		}

		pub fn children(&self) -> Vec<Self> {
			if !self.live_identity() {
				return Vec::new();
			}

			// `/proc/{pid}/task/{tid}/children` is per-task: a child fork()ed from
			// a worker thread appears under that thread's `tid`, not the tgid.
			// Walk every task subdir and union the lists, then re-validate
			// parentage.
			let mut seen: HashSet<i32> = HashSet::new();
			let mut out = Vec::new();
			let mut children_file_available = false;
			// The thread list was gone while this process runs on, or a thread
			// left between the list and the read of its children, which the
			// kernel then gave to another thread, maybe one already read
			// ([`Self::gone_while_running`]): the children are found by their
			// parent instead.
			let mut by_parent = false;
			match list_threads(self.pid) {
				Ok(entries) => {
					for entry in entries {
						let entry = match entry {
							Ok(entry) => entry,
							Err(error) if self.gone_while_running(&error) => {
								by_parent = true;
								break;
							},
							Err(_) => continue,
						};
						let name = entry.file_name();
						let Some(tid_str) = name.to_str() else {
							continue;
						};
						if tid_str.parse::<i32>().is_err() {
							continue;
						}
						match read_children(self.pid, tid_str) {
							Ok(content) => {
								// The file is readable -> this kernel has
								// CONFIG_PROC_CHILDREN.
								children_file_available = true;
								for part in content.split_whitespace() {
									let Ok(child_pid) = part.parse::<i32>() else {
										continue;
									};
									self.push_validated_child(child_pid, &mut seen, &mut out);
								}
							},
							// Once the scan is due, no later thread needs the check.
							Err(error) if !by_parent && self.gone_while_running(&error) => {
								by_parent = true;
							},
							Err(_) => {},
						}
					}
				},
				Err(error) if self.gone_while_running(&error) => by_parent = true,
				Err(_) => return out,
			}

			// Some Kata / microVM guest kernels are built without
			// CONFIG_PROC_CHILDREN, so no `.../children` file exists and the
			// walk above finds nothing — which would silently turn descendant
			// signaling (cancellation cleanup) into a no-op inside such
			// containers. Fall back to scanning `/proc` and grouping
			// by parent pid, the same primitive the macOS path uses. Only taken
			// when no `children` file was readable, or a thread list or file
			// was gone, so kernels that support it keep the cheap per-task
			// fast path.
			if !children_file_available || by_parent {
				for child_pid in sys::pids() {
					self.push_validated_child(child_pid, &mut seen, &mut out);
				}
			}
			out
		}

		/// Whether `error`, a failure to list this process's threads or to
		/// read a thread's children, says only that the list or the thread is
		/// gone while this process runs on, pinned by its start time. gVisor
		/// answers `ENOENT` for the thread list from the moment the leader
		/// thread (the one whose id is the pid) exits, while the process runs
		/// on until its last thread exits (`fsimpl/proc/subtasks.go`); Linux,
		/// only once the process is reaped, when its pidfd reads as exited. A
		/// thread that exits between the list and the read of its `children`
		/// file leaves its children to another thread of this process.
		fn gone_while_running(&self, error: &io::Error) -> bool {
			matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) && self.live_identity()
		}

		/// Validate a candidate child pid — dedup, still running, and currently
		/// parented to `self` — then push it onto `out`. Shared by the
		/// `/proc/<pid>/task/<tid>/children` fast path and the `/proc`-scan
		/// fallback (kernels without `CONFIG_PROC_CHILDREN`, or a thread list
		/// or file gone from `/proc`).
		fn push_validated_child(&self, child_pid: i32, seen: &mut HashSet<i32>, out: &mut Vec<Self>) {
			if child_pid == self.pid || !seen.insert(child_pid) {
				return;
			}
			let Some(child) = Self::from_pid(child_pid) else {
				return;
			};
			if child.live_identity() && child.parent_pid() == Some(self.pid) && self.live_identity() {
				out.push(child);
			}
		}

		pub fn parent_pid(&self) -> Option<i32> {
			if !self.live_identity() {
				return None;
			}
			let parent = sys::parent_pid(self.pid)?;
			self.live_identity().then_some(parent)
		}

		pub fn args(&self) -> Vec<String> {
			if !self.live_identity() {
				return Vec::new();
			}

			let Some(args) = sys::cmdline(self.pid) else {
				return Vec::new();
			};
			// Re-validate after the read: PID reuse between identity check and
			// read would otherwise leak an impostor's command line to callers.
			if !self.live_identity() {
				return Vec::new();
			}
			args
		}

		pub fn executable_name(&self) -> Option<String> {
			if !self.live_identity() {
				return None;
			}
			let path = executable_path(self.pid)?;
			// The procfs lookup is by numeric PID, so check again after reading.
			self.live_identity().then_some(())?;
			Some(path.file_name()?.to_str()?.to_owned())
		}

		pub fn kill(&self, signal: i32) -> bool {
			sys::pidfd_send_signal(self.pidfd.as_fd(), signal)
		}

		pub fn group_id(&self) -> Option<i32> {
			if !self.live_identity() {
				return None;
			}

			// SAFETY: `getpgid` takes a scalar PID. Revalidate the pinned identity
			// after querying so a recycled PID cannot supply an unrelated group.
			let pgid = unsafe { libc::getpgid(self.pid) };
			(pgid >= 0 && self.live_identity()).then_some(pgid)
		}

		pub fn status(&self) -> ProcessStatus {
			loop {
				let mut pollfd =
					libc::pollfd { fd: self.pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
				// SAFETY: `pollfd` points to one initialized `pollfd` element, and
				// the pidfd remains open for the duration of the call. Timeout
				// zero makes this a non-blocking readiness probe.
				let ready = unsafe { libc::poll(&raw mut pollfd, 1, 0) };
				if ready < 0 {
					// Retry on EINTR; for any other transient poll error treat the
					// pidfd as still running. The pidfd is still owned and the
					// kernel has not reported the process gone — a spurious
					// `Exited` here makes every downstream signal/kill fall
					// through silently.
					if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
						continue;
					}
					return ProcessStatus::Running;
				}
				if ready == 0 {
					return ProcessStatus::Running;
				}
				if (pollfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL))
					!= 0
				{
					return ProcessStatus::Exited;
				}
				return ProcessStatus::Running;
			}
		}

		/// Resolves once the process exits: its pidfd becomes readable then.
		pub async fn exited(&self) -> std::io::Result<()> {
			// SAFETY: the cloned `OwnedFd` keeps its descriptor open and
			// unchanged for the `AsyncFd`'s lifetime.
			let pidfd = unsafe {
				tokio::io::unix::AsyncFd::register_with_interest(
					self.pidfd.try_clone()?,
					tokio::io::Interest::READABLE,
				)
			}?;
			let _ready = pidfd.readable().await?;
			Ok(())
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			self.descendants_into(&mut out, &mut visited);
			out
		}

		fn descendants_into(&self, out: &mut Vec<Self>, visited: &mut HashSet<i32>) {
			for child in self.children() {
				if visited.insert(child.pid) {
					child.descendants_into(out, visited);
					out.push(child);
				}
			}
		}

		fn live_identity(&self) -> bool {
			self.status() == ProcessStatus::Running
				&& sys::start_time(self.pid) == Some(self.start_time)
		}
	}

	fn executable_path(pid: i32) -> Option<PathBuf> {
		fs::read_link(format!("/proc/{pid}/exe")).ok()
	}

	#[cfg(test)]
	thread_local! {
		/// Listing the threads of the paired pid on this thread fails with
		/// the paired `errno` while the process is still there, as gVisor
		/// answers `ENOENT` once the process's leader thread has exited,
		/// which Linux does only once the process is reaped.
		pub static FAIL_THREAD_LISTS: std::cell::RefCell<Vec<(i32, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };

		/// Reading the children of the paired thread id on this thread fails
		/// with the paired `errno`, as when that thread exits between the
		/// thread list and the read.
		pub static FAIL_CHILDREN_READS: std::cell::RefCell<Vec<(i32, i32)>> =
			const { std::cell::RefCell::new(Vec::new()) };
	}

	/// `Err` with the `errno` a test hook pairs with `id` in `fails`.
	#[cfg(test)]
	fn failed(
		fails: &'static std::thread::LocalKey<std::cell::RefCell<Vec<(i32, i32)>>>,
		id: i32,
	) -> io::Result<()> {
		fails.with_borrow(|fails| match fails.iter().find(|&&(at, _)| at == id) {
			Some(&(_, errno)) => Err(io::Error::from_raw_os_error(errno)),
			None => Ok(()),
		})
	}

	/// The entries of `/proc/<pid>/task`.
	fn list_threads(pid: i32) -> io::Result<fs::ReadDir> {
		#[cfg(test)]
		failed(&FAIL_THREAD_LISTS, pid)?;
		fs::read_dir(format!("/proc/{pid}/task"))
	}

	/// `/proc/<pid>/task/<tid>/children`.
	fn read_children(pid: i32, tid: &str) -> io::Result<String> {
		#[cfg(test)]
		failed(&FAIL_CHILDREN_READS, tid.parse().unwrap_or(0))?;
		fs::read_to_string(format!("/proc/{pid}/task/{tid}/children"))
	}

	/// Find processes whose `/proc/{pid}/exe` symlink resolves to exactly
	/// `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		sys::pids()
			.filter(|&pid| executable_path(pid).is_some_and(|resolved| resolved.as_os_str() == target))
			.filter_map(Process::from_pid)
			.collect()
	}
}

#[cfg(target_os = "macos")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ptr,
	};

	use omp_builtins::proc_sys as sys;

	use super::ProcessStatus;

	/// macOS does not expose pidfds; identity is pinned via the kernel-reported
	/// process start time so a recycled PID does not silently impersonate the
	/// original target.
	#[derive(Clone)]
	pub struct Process {
		pid:          i32,
		start_tvsec:  u64,
		start_tvusec: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let info = sys::bsdinfo(pid)?;
			if i32::try_from(info.pbi_pid).ok()? != pid {
				return None;
			}
			Some(Self { pid, start_tvsec: info.pbi_start_tvsec, start_tvusec: info.pbi_start_tvusec })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub fn identity(&self) -> String {
			format!("macos:{}:{}:{}", self.pid, self.start_tvsec, self.start_tvusec)
		}

		pub fn children(&self) -> Vec<Self> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			// `proc_listchildpids` (the obvious choice) is broken on recent macOS
			// kernels when queried for the *calling* process — it returns one byte
			// of padding regardless of how many children the process actually
			// has, so a process can never list its own descendants. Confirmed
			// on darwin 25.4 from C, Rust, and Bun callers via
			// `proc_listchildpids(getpid(), …)`, while `ps -P` and `pgrep -P`
			// still see the same children. Walk the whole pid table via
			// `proc_listallpids` and filter on `pbi_ppid` instead; this is the
			// same approach we already use for `find_by_path` and that the
			// Windows implementation uses via Toolhelp snapshots.
			let tree = build_process_tree();
			self.children_from_tree(&tree)
		}

		pub fn parent_pid(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			i32::try_from(info.pbi_ppid).ok().filter(|ppid| *ppid > 0)
		}

		pub fn args(&self) -> Vec<String> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			sys::args(self.pid)
		}

		pub fn executable_name(&self) -> Option<String> {
			self.live_bsdinfo()?;
			let mut path = [0u8; sys::PATH_CAPACITY];
			let path = sys::executable_path(self.pid, &mut path)?;
			// proc_pidpath takes a numeric PID, not a stable process reference.
			self.live_bsdinfo()?;
			let name = path.rsplit(|&byte| byte == b'/').next()?;
			Some(std::str::from_utf8(name).ok()?.to_owned())
		}

		pub fn kill(&self, signal: i32) -> bool {
			// Re-validate identity right before signaling. There is no atomic
			// "kill iff start_time matches" primitive on macOS, so a vanishingly
			// small window remains between this check and the syscall — but
			// matching against the recorded `(pid, start_tvsec, start_tvusec)`
			// triple eliminates the PID-reuse race in every practical case.
			if self.live_bsdinfo().is_none() {
				return false;
			}
			// SAFETY: `kill` takes integer identifiers by value and does not
			// access caller-owned memory.
			unsafe { libc::kill(self.pid, signal) == 0 }
		}

		pub fn group_id(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			i32::try_from(info.pbi_pgid).ok()
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			// One process-table snapshot per walk — building it inside the
			// recursion would re-scan every pid for every visited node,
			// producing an `O(N · D)` kernel call pattern. Mirrors the Windows
			// implementation.
			let tree = build_process_tree();
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			self.collect_descendants_from_tree(&tree, &mut visited, &mut out);
			out
		}

		fn children_from_tree(&self, tree: &HashMap<i32, Vec<i32>>) -> Vec<Self> {
			let Some(child_pids) = tree.get(&self.pid) else {
				return Vec::new();
			};
			child_pids
				.iter()
				.filter_map(|&pid| {
					let child = Self::from_pid(pid)?;
					(child.parent_pid() == Some(self.pid) && self.live_bsdinfo().is_some())
						.then_some(child)
				})
				.collect()
		}

		fn collect_descendants_from_tree(
			&self,
			tree: &HashMap<i32, Vec<i32>>,
			visited: &mut HashSet<i32>,
			out: &mut Vec<Self>,
		) {
			for child in self.children_from_tree(tree) {
				let child_pid = child.pid;
				if !visited.insert(child_pid) {
					continue;
				}
				// Post-order: grandchildren first, so leaf processes get signalled
				// before their parents during tree termination.
				let subtree_start = out.len();
				child.collect_descendants_from_tree(tree, visited, out);
				if child.parent_pid() == Some(self.pid) && self.live_bsdinfo().is_some() {
					out.push(child);
				} else {
					out.truncate(subtree_start);
				}
			}
		}

		pub fn status(&self) -> ProcessStatus {
			if self.live_bsdinfo().is_some() {
				ProcessStatus::Running
			} else {
				ProcessStatus::Exited
			}
		}

		/// Resolves once the process exits, through a kqueue `NOTE_EXIT`
		/// filter.
		pub async fn exited(&self) -> std::io::Result<()> {
			use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

			// SAFETY: `kqueue` takes no arguments; a negative result is an error.
			let kq = unsafe { libc::kqueue() };
			if kq < 0 {
				return Err(std::io::Error::last_os_error());
			}
			// SAFETY: `kq` is a fresh descriptor nothing else owns.
			let kq = unsafe { OwnedFd::from_raw_fd(kq) };
			// Scoped so the raw record (its `udata` is a `*mut c_void`) is gone
			// before the await below; holding it would make this future `!Send`.
			let registered = {
				let change = libc::kevent {
					ident:  self.pid as libc::uintptr_t,
					filter: libc::EVFILT_PROC,
					flags:  libc::EV_ADD | libc::EV_ONESHOT,
					fflags: libc::NOTE_EXIT,
					data:   0,
					udata:  ptr::null_mut(),
				};
				// SAFETY: `change` is one initialized change record; with no event
				// buffer the call only registers it and the null timeout is unused.
				unsafe {
					libc::kevent(kq.as_raw_fd(), &raw const change, 1, ptr::null_mut(), 0, ptr::null())
				}
			};
			if registered < 0 {
				let err = std::io::Error::last_os_error();
				// No such process: it is already gone.
				return (err.raw_os_error() == Some(libc::ESRCH)).ok_or(err);
			}
			// The pid may have been reused before the filter was registered, in
			// which case it watches another process; confirm identity after.
			if self.status() != ProcessStatus::Running {
				return Ok(());
			}
			// SAFETY: the `OwnedFd` keeps the kqueue open and unchanged for the
			// `AsyncFd`'s lifetime.
			let kq = unsafe {
				tokio::io::unix::AsyncFd::register_with_interest(kq, tokio::io::Interest::READABLE)
			}?;
			let _ready = kq.readable().await?;
			Ok(())
		}

		/// Returns the current `proc_bsdinfo` only if it still describes the same
		/// process this reference was opened on — i.e. the start time has not
		/// changed.
		fn live_bsdinfo(&self) -> Option<libc::proc_bsdinfo> {
			let info = sys::bsdinfo(self.pid)?;
			if info.pbi_start_tvsec == self.start_tvsec && info.pbi_start_tvusec == self.start_tvusec {
				Some(info)
			} else {
				None
			}
		}

		#[cfg(test)]
		pub(super) fn with_stale_identity(&self) -> Self {
			Self { start_tvusec: self.start_tvusec ^ 1, ..self.clone() }
		}
	}

	#[cfg(test)]
	mod tests {
		use super::*;

		#[test]
		fn snapshot_revalidates_child_parentage() {
			// A stale/cyclic snapshot must not make a process its own child.
			// This test only reads identities; no process is ever signalled.
			let pid = i32::try_from(std::process::id()).expect("self pid");
			let root = Process::from_pid(pid).expect("pin root");
			let tree = HashMap::from([(pid, vec![pid])]);
			assert!(root.children_from_tree(&tree).is_empty());
		}
	}

	/// Build a `ppid -> [pids]` map from a one-shot scan of `proc_listallpids`.
	///
	/// Used as the foundation of `Process::children` and `Process::descendants`
	/// on macOS where `proc_listchildpids` returns no children for self-queries.
	pub(super) fn build_process_tree() -> HashMap<i32, Vec<i32>> {
		let pids = sys::pids();
		let mut tree: HashMap<i32, Vec<i32>> = HashMap::with_capacity(pids.len() / 2);
		for pid in pids {
			let Some(info) = sys::bsdinfo(pid) else {
				continue;
			};
			let Ok(ppid) = i32::try_from(info.pbi_ppid) else {
				continue;
			};
			if ppid <= 0 {
				continue;
			}
			tree.entry(ppid).or_default().push(pid);
		}
		tree
	}

	/// Find processes whose libproc-reported executable path equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let mut path = [0u8; sys::PATH_CAPACITY];
		sys::pids()
			.into_iter()
			.filter(|pid| *pid > 0 && sys::executable_path(*pid, &mut path) == Some(target.as_bytes()))
			.filter_map(Process::from_pid)
			.collect()
	}
}
#[cfg(target_os = "windows")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ffi::OsStr,
		os::windows::{ffi::OsStrExt, io::OwnedHandle},
		sync::Arc,
	};

	use omp_builtins::proc_sys as sys;
	use smallvec::SmallVec;

	use super::ProcessStatus;

	const PROCESS_REFERENCE_ACCESS: u32 =
		sys::PROCESS_TERMINATE | sys::PROCESS_QUERY_LIMITED_INFORMATION | sys::SYNCHRONIZE;

	#[derive(Clone)]
	/// Stable Windows process reference backed by an owned process handle plus
	/// the kernel-reported creation time, which pins identity even if the PID is
	/// recycled while we hold the handle.
	pub struct Process {
		pid:           i32,
		handle:        Arc<OwnedHandle>,
		creation_time: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let handle =
				Arc::new(sys::open_process(u32::try_from(pid).ok()?, PROCESS_REFERENCE_ACCESS)?);
			let creation_time = sys::process_times(&handle)?.0;
			Some(Self { pid, handle, creation_time })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		pub fn identity(&self) -> String {
			format!("windows:{}:{}", self.pid, self.creation_time)
		}

		pub fn parent_pid(&self) -> Option<i32> {
			sys::parent_pid(&self.handle)
		}

		/// Read through the pinned handle, so it is always this process's
		/// command line even after the pid is reused.
		pub fn args(&self) -> Vec<String> {
			sys::command_line(&self.handle)
				.map_or_default(|command_line| sys::split_command_line(&command_line))
		}

		pub fn executable_name(&self) -> Option<String> {
			if self.status() != ProcessStatus::Running {
				return None;
			}
			let mut path = [0u16; 260];
			let mut long_path;
			let image = if let Some(image) = sys::image_path(&self.handle, &mut path) {
				image
			} else {
				long_path = vec![0u16; 32_768];
				sys::image_path(&self.handle, &mut long_path)?
			};
			// The pinned handle cannot see a process that reused this PID.
			if self.status() != ProcessStatus::Running {
				return None;
			}
			let name = image
				.rsplit(|&unit| unit == u16::from(b'\\') || unit == u16::from(b'/'))
				.next()?;
			String::from_utf16(name).ok()
		}

		pub fn children(&self) -> Vec<Self> {
			let tree = build_process_tree();
			self.children_from_tree(&tree)
		}

		/// Walk the entire descendant tree using a single Toolhelp snapshot.
		///
		/// `children()` recursing per-node would re-snapshot the whole process
		/// table for every visited descendant, making tree termination
		/// `O(N · D)` snapshots. One snapshot per termination wave is enough.
		pub fn descendants(&self) -> Vec<Self> {
			let tree = build_process_tree();
			let Ok(root) = u32::try_from(self.pid) else {
				return Vec::new();
			};
			let mut visited: HashSet<u32> = HashSet::new();
			visited.insert(root);
			let mut out = Vec::new();
			self.collect_descendants_from_tree(&tree, &mut visited, &mut out);
			out
		}

		/// The running process `child_pid`, when it really is a child of
		/// `self`. Windows never rewrites the parent id recorded for a process
		/// whose parent exited, so such an orphan is listed as a child of
		/// whichever process reuses that pid. A real child cannot have been
		/// created before its parent; an orphan older than `self` can.
		fn child(&self, child_pid: u32) -> Option<Self> {
			let child = Self::from_pid(i32::try_from(child_pid).ok()?)?;
			(child.creation_time >= self.creation_time && child.status() == ProcessStatus::Running)
				.then_some(child)
		}

		pub(super) fn children_from_tree(
			&self,
			tree: &HashMap<u32, SmallVec<[u32; 4]>>,
		) -> Vec<Self> {
			let Ok(pid_u32) = u32::try_from(self.pid) else {
				return Vec::new();
			};
			tree
				.get(&pid_u32)
				.into_iter()
				.flatten()
				.filter_map(|&child_pid| self.child(child_pid))
				.collect()
		}

		fn collect_descendants_from_tree(
			&self,
			tree: &HashMap<u32, SmallVec<[u32; 4]>>,
			visited: &mut HashSet<u32>,
			out: &mut Vec<Self>,
		) {
			let Some(children) = u32::try_from(self.pid).ok().and_then(|pid| tree.get(&pid)) else {
				return;
			};
			for &child_pid in children {
				if !visited.insert(child_pid) {
					continue;
				}
				let Some(child) = self.child(child_pid) else {
					continue;
				};
				// Post-order: collect grandchildren first so leaves are signalled
				// before their parents during tree termination.
				child.collect_descendants_from_tree(tree, visited, out);
				out.push(child);
			}
		}

		/// The handle pins the original kernel process object even after the
		/// pid is recycled, so this cannot hit a different process.
		pub fn kill(&self, _signal: i32) -> bool {
			sys::terminate(&self.handle)
		}

		pub const fn group_id() -> Option<i32> {
			None
		}

		pub fn status(&self) -> ProcessStatus {
			if sys::has_exited(&self.handle) {
				ProcessStatus::Exited
			} else {
				ProcessStatus::Running
			}
		}

		/// Resolves once the process exits, through a thread-pool wait on the
		/// process handle, so no thread is parked per waiter.
		pub async fn exited(&self) -> std::io::Result<()> {
			sys::exited(Arc::clone(&self.handle)).await
		}
	}

	/// Build a map of `parent_pid` -> [`child_pids`] for all processes.
	fn build_process_tree() -> HashMap<u32, SmallVec<[u32; 4]>> {
		let mut tree: HashMap<u32, SmallVec<[u32; 4]>> = HashMap::new();
		for entry in sys::processes() {
			tree.entry(entry.ppid).or_default().push(entry.pid);
		}
		tree
	}

	/// Find processes whose `QueryFullProcessImageNameW` result equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let target: Vec<u16> = OsStr::new(target).encode_wide().collect();
		let mut path = vec![0u16; 32_768];
		sys::processes()
			.filter(|entry| {
				sys::open_process(entry.pid, sys::PROCESS_QUERY_LIMITED_INFORMATION)
					.is_some_and(|handle| sys::image_path(&handle, &mut path) == Some(&target[..]))
			})
			.filter_map(|entry| Process::from_pid(i32::try_from(entry.pid).ok()?))
			.collect()
	}
}

/// Stable process reference.
#[derive(Clone)]
pub struct Process {
	inner: platform::Process,
}

impl Process {
	/// Open a stable process reference from a PID.
	pub fn from_pid(pid: i32) -> Option<Self> {
		platform::Process::from_pid(pid).map(Self::from_inner)
	}

	/// Open stable process references whose executable path matches exactly.
	pub fn from_path(path: String) -> Vec<Self> {
		platform::find_by_path(&path)
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Operating-system process identifier for this process reference.
	#[must_use]
	pub const fn pid(&self) -> i32 {
		self.inner.pid()
	}

	/// Opaque identity of the pinned process instance, stable after exit.
	/// Includes OS boot/start identity; equality is not permission to signal.
	#[must_use]
	pub fn identity(&self) -> String {
		self.inner.identity()
	}

	/// Parent process id for this process, when available.
	#[must_use]
	pub fn ppid(&self) -> Option<i32> {
		self.inner.parent_pid()
	}

	/// Launch arguments for this process.
	#[must_use]
	pub fn args(&self) -> Vec<String> {
		self.inner.args()
	}

	/// Basename of the running process's OS executable image, not `argv[0]`.
	/// Returns `None` when the image is unreadable or the process has exited.
	#[must_use]
	pub fn executable_name(&self) -> Option<String> {
		self.inner.executable_name()
	}

	/// Send `signal` to this process only, through its pinned identity, so it
	/// never reaches a process that reused the pid after this one was reaped.
	/// On Windows the process is terminated whatever `signal` is.
	pub fn signal(&self, signal: i32) -> bool {
		self.inner.kill(signal)
	}

	/// Send `signal` to this process and its descendants, children first.
	///
	/// On Linux and macOS the signal is forwarded as-is. On Windows there is no
	/// signal abstraction, so the `signal` argument is ignored and the entire
	/// tree is hard-killed via `TerminateProcess`. Defaults to the POSIX
	/// hard-kill signal.
	/// Refuses the host and, on Unix, its live ancestors (returns zero).
	#[must_use]
	pub fn kill_tree(&self, signal: Option<i32>) -> u32 {
		self.signal_tree(signal.unwrap_or(KILL_SIGNAL))
	}

	/// Process group id for this process, when supported by the platform.
	#[cfg(target_os = "windows")]
	#[must_use]
	pub const fn group_id(&self) -> Option<i32> {
		platform::Process::group_id()
	}

	#[cfg(not(target_os = "windows"))]
	#[must_use]
	pub fn group_id(&self) -> Option<i32> {
		self.inner.group_id().filter(|pgid| *pgid > 0)
	}

	/// Direct children of this process as stable process references.
	pub fn children(&self) -> Vec<Self> {
		self
			.inner
			.children()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Current status of this process reference.
	#[must_use]
	pub fn status(&self) -> ProcessStatus {
		self.inner.status()
	}

	/// Wait until this process exits, optionally bounded by `timeout`.
	pub async fn wait_for_exit(&self, timeout: Option<Duration>, ct: CancelToken) -> Result<bool> {
		wait_for_exit(self, &[], false, timeout, ct).await
	}
}

impl Process {
	const fn from_inner(inner: platform::Process) -> Self {
		Self { inner }
	}

	/// Walk the live descendant tree from scratch, children first. Cheap and
	/// idempotent — call it again before each signal wave so grandchildren
	/// spawned during a grace period are not missed.
	pub fn live_descendants(&self) -> Vec<Self> {
		self
			.inner
			.descendants()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	fn signal_tree(&self, signal: i32) -> u32 {
		let Some(protection) = host_protection() else {
			return 0;
		};
		self.signal_tree_excluding(signal, &protection.pids)
	}

	/// Signal this process and its live descendants (children first), skipping
	/// any pid in `protected`.
	///
	/// `protected` shields the harness itself: a run-cancellation sweep must
	/// never hard-kill the host. On Windows the
	/// descendant tree is derived from raw `th32ParentProcessID` values that
	/// outlive their recorded parent, so a freshly spawned child whose recycled
	/// pid matches the harness's stale parent pid makes the harness enumerate
	/// as a false descendant; `TerminateProcess`-ing it drops the whole session
	/// with no cleanup and no `session_exit` record (#7452, related #4605).
	fn signal_tree_excluding(&self, signal: i32, protected: &HashSet<i32>) -> u32 {
		if protected.contains(&self.pid()) {
			return 0;
		}
		let descendants = self.signalable_descendants(protected);
		let mut signaled = 0u32;
		// If self leads its own process group, also signal the group — this
		// catches grandchildren reparented to init when their immediate parent
		// died inside the descendant walk.
		if let Some(pgid) = self.group_id()
			&& pgid == self.inner.pid()
		{
			let _ = kill_process_group(pgid, signal);
		}
		for child in &descendants {
			if child.inner.kill(signal) {
				signaled += 1;
			}
		}
		if self.inner.kill(signal) {
			signaled += 1;
		}
		signaled
	}

	/// Live descendants with every protected subtree pruned, not just the exact
	/// protected pids.
	///
	/// The flattened descendant list can contain a protected node (the harness,
	/// on a Windows PID-reuse false-descendant) *together with* that node's real
	/// children, which were collected by recursing through it. Skipping only the
	/// exact protected pid would still terminate those unrelated worker/tool
	/// subprocesses, so drop every node whose recorded parent chain — within the
	/// enumerated set — passes through a protected pid (#7452 review).
	fn signalable_descendants(&self, protected: &HashSet<i32>) -> Vec<Self> {
		let descendants = self.live_descendants();
		let parents: HashMap<i32, i32> = descendants
			.iter()
			.filter_map(|descendant| descendant.ppid().map(|parent| (descendant.pid(), parent)))
			.collect();
		descendants
			.into_iter()
			.filter(|descendant| !pid_in_protected_subtree(descendant.pid(), protected, &parents))
			.collect()
	}

	/// Gracefully terminate this process and its descendants.
	///
	/// Sends `TERM_SIGNAL` to the optional process group, every live descendant,
	/// and the root, then optionally waits up to `graceful_ms` for the tree to
	/// exit before escalating to `KILL_SIGNAL`. Pass `graceful_ms < 0` to skip
	/// the wait entirely (the polite signal is still emitted). Returns `true`
	/// when the tree has exited by the end of the hard wave's wait window.
	/// Refuses the host and, on Unix, its live ancestors (returns `false`).
	///
	/// With `root_forwards_term` (Unix) the root owns the polite stop: it alone
	/// gets `TERM_SIGNAL`, signals what it runs, and exits once that is gone. A
	/// second `TERM` from here would cut a cleanup handler short. The wait and
	/// the hard wave still cover the whole tree.
	pub async fn terminate_tree(
		&self,
		group: bool,
		root_forwards_term: bool,
		graceful_ms: i32,
		timeout_ms: u32,
		ct: CancelToken,
	) -> Result<bool> {
		let Some(protection) = host_protection() else {
			return Ok(false);
		};
		let protected = protection.pids;
		if protected.contains(&self.pid()) {
			return Ok(false);
		}
		if self.status() != ProcessStatus::Running {
			return Ok(true);
		}

		// Elsewhere TERM ends the root at once, before it could forward it.
		let forwarded = root_forwards_term && cfg!(unix);
		// A root may authorize only its own group, never a group it merely
		// joined.
		let process_group = if group {
			self.group_id().filter(|pgid| *pgid == self.pid())
		} else {
			None
		};
		// A cleanup handler can leave a helper behind in the group.
		let await_group = forwarded && process_group.is_some();
		// Capture ownership before TERM can reap the root and reparent its
		// children.
		let mut descendants = self.signalable_descendants(&protected);
		#[cfg(unix)]
		let leader = process_group
			.and_then(crate::sys::proc::info)
			.filter(|_| self.status() == ProcessStatus::Running);

		// Polite wave: SIGTERM the group, every live descendant, then the root.
		if !forwarded {
			if let Some(pgid) = process_group
				&& self.group_id() == Some(pgid)
			{
				let _ = kill_process_group(pgid, TERM_SIGNAL);
			}
			for child in &descendants {
				let _ = child.inner.kill(TERM_SIGNAL);
			}
		}
		if !protected.contains(&self.pid()) {
			let _ = self.inner.kill(TERM_SIGNAL);
		}

		// Optional grace wait. A negative `graceful_ms` skips the wait entirely
		// (we still emit the polite signal so cleanup handlers can run before
		// KILL).
		if graceful_ms >= 0 {
			let grace = Duration::from_millis(graceful_ms as u64);
			let started = tokio::time::Instant::now();
			loop {
				#[allow(unused_mut, reason = "Unix only")]
				let mut slice = grace.saturating_sub(started.elapsed());
				// A cleanup handler can start a helper that outlives the root. Pin
				// what joins the group while the root still anchors it.
				#[cfg(unix)]
				if await_group && let Some(leader) = &leader {
					self.pin_group_members(leader, &mut descendants);
					slice = slice.min(Duration::from_millis(100));
				}
				if wait_for_exit(self, &descendants, await_group, Some(slice), ct.clone()).await? {
					return Ok(true);
				}
				if started.elapsed() >= grace {
					break;
				}
			}
		}

		// Retain pinned survivors even if TERM reparented them away from the
		// root.
		descendants.retain(|child| child.status() == ProcessStatus::Running);
		let mut seen: HashSet<i32> = descendants.iter().map(Self::pid).collect();
		descendants.extend(
			self
				.signalable_descendants(&protected)
				.into_iter()
				.filter(|child| seen.insert(child.pid())),
		);
		// A cached PGID alone is not ownership: a pinned member must still anchor
		// it, or the exited leader while it is unreaped, as its pid (and so the
		// group id) cannot be reused until then.
		#[cfg(unix)]
		let leader_anchors = leader.as_ref().is_some_and(anchors_group);
		#[cfg(not(unix))]
		let leader_anchors = false;
		let owned_group = process_group.filter(|pgid| {
			leader_anchors
				|| std::iter::once(self)
					.chain(&descendants)
					.any(|process| process.group_id() == Some(*pgid))
		});
		if let Some(pgid) = owned_group {
			let _ = kill_process_group(pgid, KILL_SIGNAL);
		}
		for child in &descendants {
			let _ = child.inner.kill(KILL_SIGNAL);
		}
		if !protected.contains(&self.pid()) {
			let _ = self.inner.kill(KILL_SIGNAL);
		}

		// A group that is no longer provably ours was not signalled: report what
		// is left of it instead of waiting for it.
		let limit = Duration::from_millis(u64::from(timeout_ms));
		let await_owned = await_group && owned_group.is_some();
		Ok(wait_for_exit(self, &descendants, await_owned, Some(limit), ct).await?
			&& !(await_group && self.group_outlives()))
	}

	/// Adds the live members of the group this process leads to `pinned`. They
	/// are taken only if `leader`, this process's table entry, still anchors the
	/// group id after they were pinned.
	#[cfg(unix)]
	fn pin_group_members(&self, leader: &crate::sys::proc::ProcInfo, pinned: &mut Vec<Self>) {
		let known: HashSet<i32> = pinned
			.iter()
			.filter(|process| process.status() == ProcessStatus::Running)
			.map(Self::pid)
			.collect();
		let fresh: Vec<Self> = self
			.group_members()
			.iter()
			.filter(|member| member.pid != self.pid() && !known.contains(&member.pid))
			.filter_map(|member| Self::from_pid(member.pid))
			.filter(|process| process.group_id() == Some(self.pid()))
			.collect();
		if !fresh.is_empty() && anchors_group(leader) {
			pinned.extend(fresh);
		}
	}

	/// Whether the group this process led still has live members.
	#[cfg(unix)]
	fn group_outlives(&self) -> bool {
		!self.group_members().is_empty()
	}

	#[cfg(not(unix))]
	#[allow(clippy::unused_self, clippy::missing_const_for_fn, reason = "matches the Unix method")]
	fn group_outlives(&self) -> bool {
		false
	}

	/// The live members of the group this process leads or led: a group can
	/// outlive its leader. A live leader after this process exited means the
	/// group id was reused.
	#[cfg(unix)]
	fn group_members(&self) -> Vec<crate::sys::proc::ProcInfo> {
		let pgid = self.pid();
		if !kill_process_group(pgid, 0) {
			return Vec::new();
		}
		let mut members = crate::sys::proc::group_members(pgid).unwrap_or_default();
		members.retain(|p| p.state != crate::sys::proc::ProcState::Zombie);
		if members.iter().any(|p| p.pid == pgid) && self.status() != ProcessStatus::Running {
			members.clear();
		}
		members
	}
}

/// Whether `leader` is still in the process table, running or exited but not
/// yet reaped: until it is reaped, neither its pid nor its group id is reused.
#[cfg(unix)]
fn anchors_group(leader: &crate::sys::proc::ProcInfo) -> bool {
	crate::sys::proc::info(leader.pid).is_some_and(|now| now.start == leader.start)
}

/// Shared signal guard. Unix parentage is live and revalidated; Windows PPIDs
/// can refer to recycled processes, so only the host itself is protected there.
struct HostProtection {
	pids:   HashSet<i32>,
	#[cfg(unix)]
	groups: HashSet<i32>,
}

fn host_protection() -> Option<HostProtection> {
	let pid = i32::try_from(std::process::id()).ok()?;
	#[cfg(not(unix))]
	{
		Some(HostProtection { pids: HashSet::from([pid]) })
	}
	#[cfg(unix)]
	{
		let mut protection = HostProtection { pids: HashSet::new(), groups: HashSet::new() };
		let mut process = Process::from_pid(pid)?;
		// A failed read, unstable parentage, or cycle cannot authorize a signal.
		for _ in 0..256 {
			if !protection.pids.insert(process.pid()) {
				return None;
			}
			// Kernel PGID 0 (e.g. macOS launchd) is valid ancestry metadata, but
			// never a public signal target. Keep it distinct from a failed query.
			protection.groups.insert(process.inner.group_id()?);
			if process.pid() == 1 {
				return Some(protection);
			}
			let parent_pid = process.ppid()?;
			if parent_pid == 1 {
				// PID 1 is the non-recyclable kernel init boundary. macOS may
				// deny libproc access to launchd, so it cannot require from_pid.
				// Only a revalidated live parent link authorizes this boundary.
				// SAFETY: getpgid reads scalar metadata for reserved kernel PID 1.
				let init_group = unsafe { libc::getpgid(1) };
				if init_group < 0 || process.ppid() != Some(1) {
					return None;
				}
				protection.pids.insert(1);
				protection.groups.insert(init_group);
				return Some(protection);
			}
			if parent_pid == 0 {
				// A container's init or a namespaced shell reports parent 0:
				// nothing above is visible or signalable from here.
				return (process.ppid() == Some(0)).then_some(protection);
			}
			let Some(parent) = Process::from_pid(parent_pid) else {
				// An ancestor owned by another user (macOS root `login`/`sshd`)
				// cannot be read, nor signalled by this host. Protect it and its
				// group, and end the walk there. SAFETY: getpgid reads scalar
				// metadata; the parent link is revalidated below.
				let parent_group = unsafe { libc::getpgid(parent_pid) };
				if parent_group < 0 || process.ppid() != Some(parent_pid) {
					return None;
				}
				protection.pids.insert(parent_pid);
				protection.groups.insert(parent_group);
				return Some(protection);
			};
			if process.ppid() != Some(parent.pid()) || parent.status() != ProcessStatus::Running {
				return None;
			}
			process = parent;
		}
		None
	}
}

/// True when `pid` is itself protected or descends — within the enumerated
/// `parents` map (pid -> recorded parent pid) — from a protected pid. Used to
/// prune a whole protected subtree from a cancellation sweep so a false
/// descendant of the harness cannot drag the harness's real children into the
/// kill set (#7452).
fn pid_in_protected_subtree(
	pid: i32,
	protected: &HashSet<i32>,
	parents: &HashMap<i32, i32>,
) -> bool {
	let mut current = pid;
	// Bound the walk against a corrupted or cyclic parent chain.
	for _ in 0..256 {
		if protected.contains(&current) {
			return true;
		}
		match parents.get(&current) {
			Some(&parent) if parent != current => current = parent,
			_ => return false,
		}
	}
	false
}

/// Waits until `root`, every one of `descendants` and, with `group`, every
/// member of the group `root` leads are gone; `Ok(false)` when `timeout`
/// elapsed first.
async fn wait_for_exit(
	root: &Process,
	descendants: &[Process],
	group: bool,
	timeout: Option<Duration>,
	ct: CancelToken,
) -> Result<bool> {
	ct.heartbeat()?;
	let started = tokio::time::Instant::now();
	// The root is awaited through the OS exit notification. Polling woke every
	// waiter 20 times a second, and IPC workers wait on their parent for their
	// whole life. Only what outlives it is polled: a group's membership changes.
	if root.status() == ProcessStatus::Running
		&& let Some(exited) = wait_for_root_exit(root, timeout, &ct).await
		&& !exited?
	{
		return Ok(false);
	}

	let running = |p: &Process| p.status() == ProcessStatus::Running;
	let poll_interval = Duration::from_millis(50);
	loop {
		let left =
			running(root) || descendants.iter().any(running) || (group && root.group_outlives());
		if !left {
			return Ok(true);
		}
		// Account for the process-table walks as well as the sleeps.
		let sleep_for = timeout
			.map_or(poll_interval, |limit| limit.saturating_sub(started.elapsed()).min(poll_interval));
		if sleep_for.is_zero() {
			return Ok(false);
		}
		ct.heartbeat()?;
		tokio::time::sleep(sleep_for).await;
	}
}

/// Waits for `root` to exit through the platform's exit notification:
/// `Ok(true)` once it exited, `Ok(false)` when `timeout` elapsed first.
/// `None` when no notification could be set up, so the caller polls instead.
async fn wait_for_root_exit(
	root: &Process,
	timeout: Option<Duration>,
	ct: &CancelToken,
) -> Option<Result<bool>> {
	let exited = root.inner.exited();
	let bounded = async {
		match timeout {
			Some(limit) => tokio::time::timeout(limit, exited).await.ok(),
			None => Some(exited.await),
		}
	};
	tokio::select! {
		outcome = bounded => match outcome {
			None => Some(Ok(false)),
			Some(Ok(())) => Some(Ok(true)),
			Some(Err(_)) => None,
		},
		reason = ct.wait() => Some(Err(anyhow::Error::msg(format!("Aborted: {reason:?}")))),
	}
}

/// Send `signal` to the process group `pgid`.
/// Returns false for invalid groups, host/Unix ancestor groups, unavailable
/// ancestry, or platforms without process groups.
#[allow(clippy::missing_const_for_fn, reason = "Dispatches to platform-specific implementation")]
#[must_use]
pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
	if is_protected_pgid(pgid) {
		return false;
	}
	platform_kill_process_group(pgid, signal)
}

/// Whether signalling `pgid` would hit the harness or, for 1 (`kill(-1)`),
/// every permitted process. A predicate of its own so tests can check the guard
/// without sending a signal.
#[allow(clippy::missing_const_for_fn, reason = "Dispatches to platform-specific implementation")]
fn is_protected_pgid(pgid: i32) -> bool {
	pgid <= 1 || is_protected_process_group(pgid)
}

#[cfg(unix)]
fn platform_kill_process_group(pgid: i32, signal: i32) -> bool {
	// SAFETY: `kill` takes integer identifiers by value and does not access
	// caller-owned memory. A negative PID is the POSIX process-group form.
	unsafe { libc::kill(-pgid, signal) == 0 }
}

/// Process groups are not exposed on Windows.
#[cfg(not(unix))]
const fn platform_kill_process_group(_pgid: i32, _signal: i32) -> bool {
	false
}

#[cfg(unix)]
fn is_protected_process_group(pgid: i32) -> bool {
	host_protection().is_none_or(|protection| protection.groups.contains(&pgid))
}

#[cfg(not(unix))]
const fn is_protected_process_group(_pgid: i32) -> bool {
	false
}

/// POSIX `SIGTERM` / Windows polite termination sentinel.
pub const TERM_SIGNAL: i32 = 15;

/// POSIX `SIGKILL` / Windows hard-termination sentinel.
pub const KILL_SIGNAL: i32 = 9;

/// A collection of process groups and process trees scheduled for
/// termination together.
///
/// Built incrementally from job records or PTY metadata, then signalled
/// in escalating waves (typically `TERM_SIGNAL` followed by
/// `KILL_SIGNAL` after a grace period). Process-group calls are no-ops
/// on platforms that do not expose process groups.
#[derive(Default)]
pub struct TerminationTargets {
	pgids:     Vec<i32>,
	processes: Vec<Process>,
	seen_pids: HashSet<i32>,
	/// Unix: the targets and every process descended from them, in any group
	/// or session, as of the last wave ([`crate::sys::proc::family`]). The
	/// next wave starts from it, so a member a TERM orphaned (a debugger's
	/// stopped inferior, a `setsid` daemon) still gets the KILL.
	#[cfg(unix)]
	family:    Vec<crate::sys::proc::ProcInfo>,
}

impl TerminationTargets {
	/// Create an empty target set.
	#[must_use]
	pub fn new() -> Self {
		Self::default()
	}

	/// Record a process group id. Duplicates are ignored.
	pub fn add_pgid(&mut self, pgid: i32) {
		if pgid > 0 && !self.pgids.contains(&pgid) {
			self.pgids.push(pgid);
		}
	}

	/// Record a pid. Duplicates are ignored. If the pid is alive, opens
	/// a stable [`Process`] reference so the descendant tree can be
	/// killed even if the original pid is reused later.
	///
	/// Prefer [`add_process`](Self::add_process) when the caller already holds a
	/// [`Process`] captured at spawn time: opening by pid here loses the
	/// original identity if the pid was recycled between the child exiting
	/// and this call.
	pub fn add_pid(&mut self, pid: i32) {
		if self.seen_pids.insert(pid)
			&& let Some(process) = Process::from_pid(pid)
		{
			self.processes.push(process);
		}
	}

	/// Record a pre-pinned [`Process`] handle. Duplicates (by pid) are ignored.
	///
	/// This is the correct entry point when the caller captured the handle at
	/// spawn time — the handle already pins OS-level identity, so no `from_pid`
	/// re-open (and its PID-reuse race) is needed at cancellation time.
	pub fn add_process(&mut self, process: Process) {
		if self.seen_pids.insert(process.pid()) {
			self.processes.push(process);
		}
	}

	/// True when no targets have been recorded.
	#[must_use]
	pub const fn is_empty(&self) -> bool {
		self.pgids.is_empty() && self.processes.is_empty()
	}

	/// Send `signal` to every recorded target. Failures are swallowed:
	/// targets routinely exit between collection and signalling, and
	/// the caller's policy is "best effort".
	///
	/// On Unix each wave first takes the targets' whole family from one scan
	/// of the process table (starting from the previous wave's), then signals
	/// the groups and every member outside them, and continues the stopped
	/// ones; elsewhere it signals each process tree.
	pub fn signal(&mut self, signal: i32) {
		#[cfg(unix)]
		self.refresh_family();
		for &pgid in &self.pgids {
			let _ = kill_process_group(pgid, signal);
		}
		#[cfg(unix)]
		crate::sys::proc::signal_each(
			self.family.iter().filter(|p| !self.pgids.contains(&p.pgid)),
			signal,
		);
		#[cfg(not(unix))]
		for process in &self.processes {
			let _ = process.signal_tree(signal);
		}
	}

	/// Re-take [`TerminationTargets::family`] from the recorded processes
	/// still running, the members of the recorded groups, and the previous
	/// family.
	#[cfg(unix)]
	fn refresh_family(&mut self) {
		use crate::sys::proc;
		let Ok(table) = proc::list() else {
			return;
		};
		// Fura fork: upstream's self-group guard widened to the host's protected
		// (self and ancestor) groups, decided once per recorded group.
		let groups: Vec<i32> = self
			.pgids
			.iter()
			.copied()
			.filter(|&pgid| !is_protected_process_group(pgid))
			.collect();
		let mut roots: Vec<proc::ProcInfo> = table
			.iter()
			.filter(|p| groups.contains(&p.pgid))
			.cloned()
			.collect();
		for process in &self.processes {
			// Still running after the scan: its pid named it during the scan.
			if process.status() == ProcessStatus::Running
				&& let Some(p) = table.iter().find(|p| p.pid == process.pid())
			{
				roots.push(p.clone());
			}
		}
		roots.append(&mut self.family);
		self.family = proc::family(&table, &roots);
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The harness pid must be the only protected pid. Including its recorded
	/// parent would be unsafe on Windows: that stale numeric pid can have been
	/// recycled onto the timed-out command, causing cancellation to spare the
	/// hung target and its whole subtree.
	#[cfg(windows)]
	#[test]
	fn host_protected_pids_includes_self() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		assert_eq!(
			host_protection().expect("host protection").pids,
			HashSet::from([self_pid]),
			"Windows must not protect recycled raw parent PIDs",
		);
	}

	/// Regression test for the #7453 review: pruning a protected node must drop
	/// its whole subtree, not just the exact protected pid. A Windows PID-reuse
	/// false-descendant collects the harness together with the harness's real
	/// children (LSP servers, worker/tool subprocesses); skipping only the host
	/// pid would still terminate those. `pid_in_protected_subtree` walks the
	/// enumerated parent map so any node under a protected pid is excluded.
	#[test]
	fn protected_subtree_is_pruned_not_just_the_pid() {
		// root(1) -> host(2, protected) -> worker(3); root(1) -> real_child(4).
		let parents: HashMap<i32, i32> = HashMap::from([(2, 1), (3, 2), (4, 1)]);
		let protected: HashSet<i32> = HashSet::from([2]);

		assert!(
			pid_in_protected_subtree(2, &protected, &parents),
			"the protected node itself must be excluded",
		);
		assert!(
			pid_in_protected_subtree(3, &protected, &parents),
			"a child collected through the protected node must be excluded too",
		);
		assert!(
			!pid_in_protected_subtree(4, &protected, &parents),
			"a real child of the sweep root must still be signalled",
		);
		assert!(
			!pid_in_protected_subtree(1, &protected, &parents),
			"the sweep root must not be pruned",
		);
	}

	/// Windows keeps the parent pid an orphan recorded, so after its parent
	/// exits the orphan is listed under whichever later process reuses that
	/// pid. The walk must not adopt it: an older process cannot be the child of
	/// a newer one, and a cancellation sweep would otherwise terminate an
	/// unrelated program.
	#[cfg(windows)]
	#[test]
	fn descendant_walk_skips_processes_older_than_their_listed_parent() {
		use std::{process::Command, thread, time::Duration};

		let spawn = || {
			Command::new("ping")
				.args(["-n", "30", "127.0.0.1"])
				.stdout(std::process::Stdio::null())
				.spawn()
				.expect("spawn sleeper")
		};
		let mut older = spawn();
		// Creation times have coarse granularity; keep the two apart.
		thread::sleep(Duration::from_millis(50));
		let mut newer = spawn();
		let (older_pid, newer_pid) = (older.id(), newer.id());
		let pin = |pid: u32| platform::Process::from_pid(i32::try_from(pid).unwrap()).unwrap();

		// A snapshot in which the older process names the newer one as its
		// parent, as it would after its own parent exited and the pid was reused.
		let tree = HashMap::from([(newer_pid, smallvec::SmallVec::from_slice(&[older_pid]))]);
		assert!(
			pin(newer_pid).children_from_tree(&tree).is_empty(),
			"an older process is not a child"
		);

		// The same entry is accepted when the listed child is newer.
		let tree = HashMap::from([(older_pid, smallvec::SmallVec::from_slice(&[newer_pid]))]);
		let children = pin(older_pid).children_from_tree(&tree);
		assert_eq!(
			children
				.iter()
				.map(platform::Process::pid)
				.collect::<Vec<_>>(),
			[i32::try_from(newer_pid).unwrap()]
		);

		let _ = older.kill();
		let _ = newer.kill();
		let _ = older.wait();
		let _ = newer.wait();
	}

	#[test]
	fn executable_name_matches_current_image() {
		let pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let process = Process::from_pid(pid).expect("pin self");
		let image = std::env::current_exe().expect("current executable");
		assert_eq!(
			process.executable_name().as_deref(),
			image.file_name().and_then(std::ffi::OsStr::to_str)
		);
	}

	/// `kill_process_group` is the last line of defense: even if a future
	/// caller manages to feed the harness's own pgid into the signal path,
	/// this wrapper must refuse to deliver the signal.
	/// Checked through the predicate: a regressed guard must not signal the test
	/// run.
	#[cfg(unix)]
	#[test]
	fn protected_pgid_boundary_rejects_own_and_broadcast_groups() {
		// SAFETY: `getpgid(0)` queries the calling process and does not touch
		// caller-owned memory.
		let self_pgid = unsafe { libc::getpgid(0) };
		assert!(self_pgid > 0, "getpgid(0) failed");
		for pgid in [-1, 0, 1, self_pgid] {
			assert!(is_protected_pgid(pgid), "pgid {pgid} must be refused");
		}
	}

	/// All real signal probes run behind an observed setsid + GO handshake.
	/// Even a guard-free RED can only kill disposable processes, never this
	/// runner.
	#[cfg(unix)]
	#[test]
	fn process_safety_isolated_regressions() {
		for mode in [
			"self-group",
			"zero-group",
			"protected-root",
			"ancestor-kill",
			"ancestor-term",
			"ancestor-term-group",
			"ancestor-group",
			"sibling-group",
			"owned-child",
			"nonleader-group",
			"reparented-child",
		] {
			run_safety_probe(mode, None);
		}
		#[cfg(target_os = "macos")]
		run_safety_probe("stale-root", None);
	}

	#[cfg(unix)]
	struct DisposableChild(std::process::Child);

	#[cfg(unix)]
	impl Drop for DisposableChild {
		fn drop(&mut self) {
			// Owned, unreaped Child only; never reopen a numeric PID for cleanup.
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	#[cfg(unix)]
	fn run_safety_probe(mode: &str, target: Option<i32>) {
		use std::{
			io::{BufRead, BufReader, Write},
			os::unix::process::CommandExt,
			process::{Command, Stdio},
		};
		let mut command = Command::new(std::env::current_exe().expect("test executable"));
		command
			.args(["--exact", "proctree::tests::process_safety_probe", "--ignored", "--nocapture"])
			.env("OMP_PROCESS_SAFETY_MODE", mode)
			.env("OMP_PROCESS_SAFETY_TARGET", target.unwrap_or(0).to_string())
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::inherit());
		// SAFETY: only async-signal-safe syscalls run between fork and exec.
		unsafe {
			command.pre_exec(move || {
				let result = if target.is_none() {
					libc::setsid()
				} else {
					libc::setpgid(0, 0)
				};
				if result < 0 {
					Err(std::io::Error::last_os_error())
				} else {
					Ok(())
				}
			});
		}
		let mut child = DisposableChild(command.spawn().expect("spawn isolated probe"));
		let pid = i32::try_from(child.0.id()).expect("child pid");
		let mut output = BufReader::new(child.0.stdout.take().expect("probe stdout"));
		let mut line = String::new();
		loop {
			line.clear();
			assert!(output.read_line(&mut line).expect("probe handshake") > 0, "no READY: {mode}");
			if line.starts_with("OMP_PROCESS_READY ") {
				break;
			}
		}
		let reported: Vec<i32> = line
			.split_whitespace()
			.skip(1)
			.map(|part| part.parse().expect("numeric handshake"))
			.collect();
		// SAFETY: scalar, read-only process/session queries.
		let (pgid, sid, own_pgid, own_sid) =
			unsafe { (libc::getpgid(pid), libc::getsid(pid), libc::getpgrp(), libc::getsid(0)) };
		assert_eq!(reported, vec![pid, pgid, sid], "kernel must confirm handshake");
		assert_eq!(pgid, pid, "probe must lead a disposable group");
		assert_ne!(pgid, own_pgid, "runner group must never be a probe target");
		if target.is_none() {
			assert_eq!(sid, pid, "sandbox must lead its own session");
			assert_ne!(sid, own_sid, "runner session must remain outside sandbox");
		} else {
			assert_eq!(sid, own_sid, "nested probe must stay in disposable session");
			assert_eq!(own_sid, own_pgid, "only sandbox leader may launch ancestor probes");
		}
		child
			.0
			.stdin
			.as_mut()
			.expect("probe stdin")
			.write_all(b"GO\n")
			.expect("authorize probe");
		// Drain stdout before wait so libtest output cannot fill the pipe.
		let mut rest = String::new();
		std::io::Read::read_to_string(&mut output, &mut rest).expect("probe result");
		let status = child.0.wait().expect("reap probe");
		assert!(status.success(), "isolated probe {mode} failed: {status}\n{rest}");
	}

	#[cfg(unix)]
	fn disposable_sleep() -> DisposableChild {
		DisposableChild(
			std::process::Command::new("sleep")
				.arg("30")
				.spawn()
				.expect("spawn sentinel"),
		)
	}

	#[cfg(unix)]
	fn terminate_probe(process: &Process, group: bool) -> bool {
		tokio::runtime::Builder::new_current_thread()
			.enable_all()
			.build()
			.expect("runtime")
			.block_on(process.terminate_tree(group, false, -1, 1000, CancelToken::default()))
			.expect("terminate result")
	}

	#[cfg(unix)]
	#[test]
	#[ignore = "subprocess entrypoint; use process_safety_isolated_regressions"]
	fn process_safety_probe() {
		use std::io::Write;
		let Ok(mode) = std::env::var("OMP_PROCESS_SAFETY_MODE") else {
			return;
		};
		// No signal-based watchdog: it exits only this disposable process.
		std::thread::spawn(|| {
			std::thread::sleep(Duration::from_secs(10));
			std::process::exit(124);
		});
		// SAFETY: read-only queries of this disposable process.
		let (pid, pgid, sid) = unsafe { (libc::getpid(), libc::getpgrp(), libc::getsid(0)) };
		println!("\nOMP_PROCESS_READY {pid} {pgid} {sid}");
		std::io::stdout().flush().expect("flush READY");
		let mut go = String::new();
		std::io::stdin().read_line(&mut go).expect("read GO");
		assert_eq!(go, "GO\n", "no signals before controller confirms isolation");
		assert_eq!(pid, pgid);

		if let Some(operation) = mode.strip_prefix("worker-") {
			let target: i32 = std::env::var("OMP_PROCESS_SAFETY_TARGET")
				.expect("target")
				.parse()
				.expect("target pid");
			// SAFETY: read-only queries. Never use the external runner as target.
			let parent_pid = unsafe { libc::getppid() };
			assert_eq!(sid, parent_pid, "parent must be the disposable session leader");
			assert_ne!(pid, sid, "worker must have a separate group");
			let parent = Process::from_pid(parent_pid).expect("pin disposable parent");
			let root = Process::from_pid(target).expect("pin disposable target");
			if operation == "sibling-group" {
				assert_eq!(root.ppid(), Some(parent_pid));
				assert!(terminate_probe(&root, true), "own sibling target remains terminable");
			} else {
				assert_eq!(target, parent_pid, "only disposable parent may be targeted");
				match operation {
					"ancestor-kill" => assert_eq!(root.kill_tree(Some(KILL_SIGNAL)), 0),
					"ancestor-term" => assert!(!terminate_probe(&root, false)),
					"ancestor-term-group" => assert!(!terminate_probe(&root, true)),
					"ancestor-group" => assert!(!kill_process_group(sid, TERM_SIGNAL)),
					_ => panic!("unknown worker operation"),
				}
			}
			assert_eq!(parent.status(), ProcessStatus::Running, "disposable ancestor must survive");
			return;
		}

		assert_eq!(sid, pid, "only isolated session leader may run probes");
		let sentinel = disposable_sleep();
		let sentinel_ref = Process::from_pid(sentinel.0.id() as i32).expect("pin sentinel");
		let own = Process::from_pid(pid).expect("pin disposable leader");
		match mode.as_str() {
			"self-group" => assert!(!kill_process_group(pgid, TERM_SIGNAL)),
			"zero-group" => assert!(!kill_process_group(0, TERM_SIGNAL)),
			"protected-root" => {
				assert_eq!(own.signal_tree_excluding(KILL_SIGNAL, &HashSet::from([pid])), 0);
			},
			"ancestor-kill" | "ancestor-term" | "ancestor-term-group" | "ancestor-group" => {
				run_safety_probe(&format!("worker-{mode}"), Some(pid));
			},
			"sibling-group" => {
				let mut target = disposable_sleep();
				let target_pid = target.0.id() as i32;
				// Reap concurrently: macOS reports unreaped zombies as Running.
				let reaper = std::thread::spawn(move || target.0.wait().expect("reap sibling"));
				run_safety_probe("worker-sibling-group", Some(target_pid));
				assert!(!reaper.join().expect("sibling reaper").success());
			},
			"owned-child" => {
				let mut target = disposable_sleep();
				let pinned = Process::from_pid(target.0.id() as i32).expect("pin owned child");
				let identity = pinned.identity();
				assert_eq!(
					Process::from_pid(pinned.pid())
						.expect("reopen live child")
						.identity(),
					identity
				);
				assert_ne!(identity, sentinel_ref.identity());
				let reaper = std::thread::spawn(move || target.0.wait().expect("reap owned child"));
				assert!(terminate_probe(&pinned, true), "own child must remain terminable");
				let _ = reaper.join().expect("owned child reaper");
				assert_eq!(pinned.status(), ProcessStatus::Exited);
				assert_eq!(pinned.identity(), identity, "identity survives process exit");
			},
			"nonleader-group" => {
				use std::{os::unix::process::CommandExt, process::Command};
				let leader = DisposableChild(
					Command::new("sleep")
						.arg("30")
						.process_group(0)
						.spawn()
						.expect("spawn unrelated group leader"),
				);
				let leader_ref = Process::from_pid(leader.0.id() as i32).expect("pin group leader");
				let group = leader_ref.group_id().expect("group");
				assert_eq!(group, leader_ref.pid());
				assert_ne!(group, pgid);
				let peer = DisposableChild(
					Command::new("sleep")
						.arg("30")
						.process_group(group)
						.spawn()
						.expect("spawn group sentinel"),
				);
				let peer_ref = Process::from_pid(peer.0.id() as i32).expect("pin group sentinel");
				let mut target = DisposableChild(
					Command::new("sleep")
						.arg("30")
						.process_group(group)
						.spawn()
						.expect("spawn nonleader target"),
				);
				let pinned = Process::from_pid(target.0.id() as i32).expect("pin target");
				assert_eq!(pinned.group_id(), Some(group));
				assert_eq!(peer_ref.group_id(), Some(group));
				let reaper = std::thread::spawn(move || target.0.wait().expect("reap target"));
				assert!(terminate_probe(&pinned, true));
				let _ = reaper.join().expect("target reaper");
				assert_eq!(
					leader_ref.status(),
					ProcessStatus::Running,
					"nonleader cannot authorize group"
				);
				assert_eq!(
					peer_ref.status(),
					ProcessStatus::Running,
					"unrelated group member must survive"
				);
			},
			"reparented-child" => {
				use std::{
					io::{BufRead, BufReader},
					os::unix::process::CommandExt,
					process::{Command, Stdio},
				};
				// Child ignores TERM; root exits on TERM. Pin both before the first
				// wave, then require KILL to reach the reparented surviving child.
				let mut target = DisposableChild(
					Command::new("sh")
						.args([
							"-c",
							r#"trap 'exit 0' TERM; sh -c 'trap "" TERM; echo "$$"; exec sleep 30' & read ignored"#,
						])
						.process_group(0)
						.stdin(Stdio::piped())
						.stdout(Stdio::piped())
						.spawn()
						.expect("spawn owned tree"),
				);
				let pinned = Process::from_pid(target.0.id() as i32).expect("pin root");
				let mut child_pid = String::new();
				BufReader::new(target.0.stdout.take().expect("tree stdout"))
					.read_line(&mut child_pid)
					.expect("child READY");
				let child = Process::from_pid(child_pid.trim().parse().expect("child pid"))
					.expect("pin child before root exit");
				assert_eq!(child.ppid(), Some(pinned.pid()));
				assert_eq!(pinned.group_id(), Some(pinned.pid()));
				assert_eq!(child.group_id(), Some(pinned.pid()));
				// Child::wait closes its stdin; keep the pipe open so only TERM,
				// not the concurrent reaper, releases the root's read.
				let _root_stdin = target.0.stdin.take().expect("retain root stdin");
				let reaper = std::thread::spawn(move || target.0.wait().expect("reap root"));
				let terminated = tokio::runtime::Builder::new_current_thread()
					.enable_all()
					.build()
					.expect("runtime")
					.block_on(pinned.terminate_tree(true, false, 100, 1000, CancelToken::default()))
					.expect("terminate tree");
				let _ = reaper.join().expect("root reaper");
				assert!(terminated, "retained child must not escape cleanup when root exits");
				assert_eq!(child.status(), ProcessStatus::Exited);
			},
			#[cfg(target_os = "macos")]
			"stale-root" => {
				let stale = own.inner.with_stale_identity();
				assert!(stale.descendants().is_empty(), "expired root cannot enumerate new children");
				assert!(stale.children().is_empty());
			},
			_ => panic!("unknown probe mode"),
		}
		assert_eq!(sentinel_ref.status(), ProcessStatus::Running, "unrelated sentinel must survive");
	}

	/// Regression test for the macOS `proc_listchildpids` brokenness: on
	/// darwin 25.4+ the kernel returns no entries when a process queries its
	/// own children via that API, so `Process::descendants` produced an empty
	/// list and termination cleanup silently became a no-op. The replacement
	/// path scans `proc_listallpids` and groups by `pbi_ppid`, which actually
	/// works. Linux has always worked via `/proc`.
	#[cfg(unix)]
	#[test]
	fn descendants_includes_freshly_spawned_child() {
		use std::{process::Command, thread, time::Duration};

		let mut child = Command::new("sleep")
			.arg("10")
			.spawn()
			.expect("spawn sleep");
		let child_pid = i32::try_from(child.id()).expect("child pid fits in i32");

		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let harness = Process::from_pid(self_pid).expect("harness Process ref");

		// Allow a few polling iterations so the kernel's process-table query
		// settles on a loaded host. proc_listallpids reflects newly forked pids
		// within milliseconds in practice; 1s is a comfortable upper bound.
		let mut found = false;
		for _ in 0..40 {
			if harness
				.live_descendants()
				.iter()
				.any(|descendant| descendant.pid() == child_pid)
			{
				found = true;
				break;
			}
			thread::sleep(Duration::from_millis(25));
		}

		let _ = child.kill();
		let _ = child.wait();

		assert!(
			found,
			"freshly spawned child pid {child_pid} must appear in `live_descendants` so the \
			 cancellation cleanup can reach it; this regressed on macOS when the walk relied on the \
			 broken `proc_listchildpids`",
		);
	}

	/// `TerminationTargets::add_process` must accept a pre-pinned handle
	/// without going through `Process::from_pid`, so a caller that pinned the
	/// handle at spawn time avoids the PID-reuse race.
	#[cfg(unix)]
	#[test]
	fn add_process_bypasses_from_pid_lookup() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let pinned = Process::from_pid(self_pid).expect("pin self");

		let mut targets = TerminationTargets::new();
		targets.add_process(pinned.clone());
		assert!(!targets.is_empty(), "add_process must record the pinned handle");

		// Adding the same pid again through either entry point must dedupe:
		// otherwise every wave in `terminate_run` would re-signal the same
		// tree N times.
		targets.add_process(pinned);
		targets.add_pid(self_pid);
		assert_eq!(targets.processes.len(), 1, "duplicate pids must be deduped");
	}

	/// `wait_for_exit` on a lone process resolves when it exits, reports a
	/// timeout as `false`, and surfaces cancellation as an abort error.
	#[tokio::test(flavor = "multi_thread")]
	async fn wait_for_exit_resolves_times_out_and_aborts() {
		use std::process::Command;

		#[cfg(unix)]
		let mut child = Command::new("sleep")
			.arg("30")
			.spawn()
			.expect("spawn sleep");
		#[cfg(windows)]
		let mut child = Command::new("ping")
			.args(["-n", "30", "127.0.0.1"])
			.stdout(std::process::Stdio::null())
			.spawn()
			.expect("spawn sleeper");
		let process = Process::from_pid(i32::try_from(child.id()).unwrap()).expect("pin child");

		let waited = process
			.wait_for_exit(Some(Duration::from_millis(100)), CancelToken::default())
			.await
			.expect("bounded wait");
		assert!(!waited, "a running process times out");

		let aborted = process
			.wait_for_exit(None, CancelToken::new(Some(100)))
			.await
			.expect_err("an expired token aborts the wait");
		assert_eq!(aborted.to_string(), "Aborted: Timeout");

		let waiter = {
			let process = process.clone();
			tokio::spawn(async move {
				process
					.wait_for_exit(Some(Duration::from_secs(20)), CancelToken::default())
					.await
			})
		};
		tokio::time::sleep(Duration::from_millis(50)).await;
		child.kill().expect("kill child");
		let exited = tokio::time::timeout(Duration::from_secs(5), waiter)
			.await
			.expect("the wait ends promptly after exit")
			.expect("waiter task")
			.expect("wait result");
		assert!(exited, "exit resolves the wait");
		let _ = child.wait();
	}

	/// A service's cleanup can start a helper after the descendant snapshot.
	/// The group still needs the hard signal if the service exits first.
	#[cfg(unix)]
	#[tokio::test]
	async fn service_stop_reaps_a_helper_started_by_the_term_handler() {
		use std::{
			io::{BufRead, BufReader},
			os::unix::process::CommandExt,
			process::{Command, Stdio},
		};

		let mut child = Command::new("/bin/sh")
			.args([
				"-c",
				"trap 'sleep 30 >/dev/null & echo $!; exit 0' TERM; echo ready; read -r input",
			])
			.process_group(0)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.spawn()
			.unwrap();
		let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
		assert_eq!(lines.next().unwrap().unwrap(), "ready");
		let leader = Process::from_pid(i32::try_from(child.id()).unwrap()).unwrap();
		let stopped = leader
			.terminate_tree(true, true, 300, 2_000, CancelToken::default())
			.await
			.unwrap();
		let helper = lines.next().unwrap().unwrap().parse().unwrap();
		let survivor = Process::from_pid(helper).filter(|p| p.group_id() == Some(leader.pid()));
		if let Some(p) = &survivor {
			let _ = p.signal(KILL_SIGNAL);
		}
		let _ = child.wait();
		assert!(stopped && survivor.is_none(), "helper {helper} outlived the stop");
	}

	/// Fura fork: a helper the cleanup started while the root still ran is
	/// pinned and killed, even though the root is reaped the moment it exits.
	/// One started right before that cannot be proven ours: it is left running
	/// and reported, without waiting for it.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn service_stop_with_a_reaped_root_kills_only_helpers_it_pinned() {
		use std::{
			io::{BufRead, BufReader},
			os::unix::process::CommandExt,
			process::{Command, Stdio},
		};

		for (linger, owned) in [("sleep 1", true), (":", false)] {
			let trap = format!("trap 'sleep 30 >/dev/null & echo $!; {linger}; exit 0' TERM");
			let mut child = Command::new("/bin/sh")
				.args(["-c", &format!("{trap}; echo ready; read -r input")])
				.process_group(0)
				.stdin(Stdio::piped())
				.stdout(Stdio::piped())
				.spawn()
				.unwrap();
			// `wait` would close it and end the `read`.
			let stdin = child.stdin.take();
			let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
			assert_eq!(lines.next().unwrap().unwrap(), "ready");
			let leader = Process::from_pid(i32::try_from(child.id()).unwrap()).unwrap();
			let reaper = std::thread::spawn(move || child.wait());
			let started = std::time::Instant::now();
			let stopped = leader
				.terminate_tree(true, true, 2_000, 10_000, CancelToken::default())
				.await
				.unwrap();
			let took = started.elapsed();
			let _ = reaper.join();
			drop(stdin);
			let helper = lines.next().unwrap().unwrap().parse().unwrap();
			let survivor = Process::from_pid(helper).filter(|p| p.group_id() == Some(leader.pid()));
			if let Some(p) = &survivor {
				let _ = p.signal(KILL_SIGNAL);
			}
			// The short-lived root can still be caught unreaped, which is as good.
			assert_eq!(stopped, survivor.is_none(), "an outliving helper must be reported");
			assert!(!owned || stopped, "helper {helper} outlived the stop");
			assert!(took < Duration::from_secs(5), "waited {took:?} for a group it will not kill");
		}
	}

	/// Starts `sh`, which runs a `sleep 30` and waits for it, then `exec`s a
	/// second `sleep 30`, so that its exit status says whether a signal
	/// reached the `sh` itself, not only its sleep. Returns the `sh` and the
	/// first sleep's pid.
	#[cfg(target_os = "linux")]
	fn sh_with_a_sleep() -> (std::process::Child, i32) {
		use std::io::BufRead as _;

		let mut root = std::process::Command::new("sh")
			.args(["-c", "sleep 30 & echo $!; wait; exec sleep 30"])
			.stdout(std::process::Stdio::piped())
			.spawn()
			.unwrap();
		let mut line = String::new();
		std::io::BufReader::new(root.stdout.take().unwrap())
			.read_line(&mut line)
			.unwrap();
		(root, line.trim().parse().unwrap())
	}

	/// gVisor answers a listing of `/proc/<pid>/task` with `ENOENT` from the
	/// moment the process's leader thread exits, while the process, and so
	/// its pidfd, runs on until its last thread exits
	/// (`fsimpl/proc/subtasks.go`, `kernel/pidfd.go`). The walk found none
	/// of the process's children then, so a kill left them running. Here
	/// the root's thread list gives that answer while the root runs: the
	/// walk finds the root's child by its parent, so `kill_tree` kills both.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_thread_list_gone_from_proc_finds_the_children_by_their_parent() {
		let (mut root, sleep_pid) = sh_with_a_sleep();
		let root_pid = i32::try_from(root.id()).unwrap();
		let pinned = Process::from_pid(root_pid).expect("pin the root");
		let sleep = Process::from_pid(sleep_pid).expect("pin the sleep");
		platform::FAIL_THREAD_LISTS.set(vec![(root_pid, libc::ENOENT)]);
		let killed = pinned.kill_tree(Some(KILL_SIGNAL));
		platform::FAIL_THREAD_LISTS.take();
		if killed != 2 {
			let _ = sleep.signal(KILL_SIGNAL);
		}
		let status = root.wait().unwrap();
		assert_eq!(killed, 2, "the root and its sleep");
		let signal = std::os::unix::process::ExitStatusExt::signal(&status);
		assert_eq!(signal, Some(KILL_SIGNAL), "the root was killed");
		while sleep.status() == ProcessStatus::Running {
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// The variable that lets [`a_thread_that_forked_a_sleep`] run.
	#[cfg(target_os = "linux")]
	const FORKING_THREAD: &str = "PI_SHELL_TEST_FORKING_THREAD";

	/// A child is listed in the `children` file of the thread that forked
	/// it. When that thread exits between the thread list and the read of
	/// its file, the kernel gives its children to another thread of the
	/// process, whose file the walk may have read already: the walk then
	/// missed the child. Here the root is a test process whose second
	/// thread forked a `sleep`, and the read of that thread's file fails as
	/// when the thread has exited. The walk finds the sleep by its parent,
	/// so `kill_tree` kills both.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_thread_that_left_before_its_children_were_read_loses_no_child() {
		use std::io::BufRead as _;

		let mut root = std::process::Command::new(std::env::current_exe().unwrap())
			.args([
				"--exact",
				"proctree::tests::a_thread_that_forked_a_sleep",
				"--ignored",
				"--nocapture",
				"--test-threads=1",
			])
			.env(FORKING_THREAD, "1")
			.stdout(std::process::Stdio::piped())
			.spawn()
			.unwrap();
		// The harness writes `test <name> ... ` before the test runs, so the
		// helper's words follow it on the same line.
		let forked = std::io::BufReader::new(root.stdout.take().unwrap())
			.lines()
			.map(Result::unwrap)
			.find_map(|line| {
				let (tid, sleep) = line.split_once("FORKED ")?.1.split_once(' ')?;
				Some((tid.parse::<i32>().unwrap(), sleep.parse::<i32>().unwrap()))
			});
		let (tid, sleep_pid) = forked.expect("the root's thread forked a sleep");
		let root_pid = i32::try_from(root.id()).unwrap();
		let pinned = Process::from_pid(root_pid).expect("pin the root");
		let sleep = Process::from_pid(sleep_pid).expect("pin the sleep");
		platform::FAIL_CHILDREN_READS.set(vec![(tid, libc::ENOENT)]);
		let killed = pinned.kill_tree(Some(KILL_SIGNAL));
		platform::FAIL_CHILDREN_READS.take();
		if killed != 2 {
			let _ = sleep.signal(KILL_SIGNAL);
		}
		let status = root.wait().unwrap();
		assert_eq!(killed, 2, "the root and its sleep");
		let signal = std::os::unix::process::ExitStatusExt::signal(&status);
		assert_eq!(signal, Some(KILL_SIGNAL), "the root was killed");
		while sleep.status() == ProcessStatus::Running {
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// Run in a child process by
	/// [`a_thread_that_left_before_its_children_were_read_loses_no_child`]:
	/// a second thread forks a `sleep 30`, prints its own thread id and the
	/// sleep's pid, and waits for the sleep; the first thread waits a
	/// minute, unless the process is killed first.
	#[cfg(target_os = "linux")]
	#[test]
	#[ignore = "spawned by a_thread_that_left_before_its_children_were_read_loses_no_child"]
	fn a_thread_that_forked_a_sleep() {
		if std::env::var_os(FORKING_THREAD).is_none() {
			return;
		}
		std::thread::spawn(|| {
			let mut sleep = std::process::Command::new("sleep")
				.arg("30")
				.stdout(std::process::Stdio::null())
				.spawn()
				.unwrap();
			// SAFETY: gettid takes no arguments.
			let tid = unsafe { libc::gettid() };
			println!("FORKED {tid} {}", sleep.id());
			let _ = sleep.wait();
		});
		std::thread::sleep(Duration::from_secs(60));
	}
}
