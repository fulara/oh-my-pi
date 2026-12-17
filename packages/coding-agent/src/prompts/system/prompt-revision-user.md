<prompt-revision>
Revise the user's draft message below, applying their instructions. The result is the user's next message in this conversation.
- Write as the user: their voice, tone, and phrasing, judged only from messages they typed themselves. Keep the draft's language unless the instructions ask for another.
- Keep the draft's intent and every concrete detail (names, paths, numbers, code) unless the instructions change them.
- Use the conversation as context: resolve what the draft refers to and keep it consistent with what was said.
- Reply with the revised message only, exactly as the user would send it. Several lines are fine when the message needs them. No quotes, preamble, explanation, or markdown fence around it.
- NEVER answer the draft, carry out its request, or use tools.

<draft>
{{ draft }}
</draft>

<instructions>
{{ instructions }}
</instructions>
</prompt-revision>
