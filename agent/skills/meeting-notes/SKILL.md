---
name: meeting-notes
description: Turn raw meeting notes, chat threads, or voice transcripts into structured Decisions, Action Items, and memory candidates.
input: "paste meeting notes, thread, or attach a voice note"
triggers: [meeting notes, 회의록, 회의 정리, 미팅 정리, 미팅 요약, 회의 요약, 会议纪要]
---

# Meeting Notes

Convert unstructured notes or transcripts into an actionable summary without losing owners or dates.

## Steps
1. Extract and present in three concise blocks:
   - **Decisions**: concrete choices made (one line each).
   - **Action Items**: `- [ ] <task> — <owner> (<due date if stated>)`.
   - **Open Questions**: unresolved items requiring follow-up.
2. Identify up to 3 durable facts/decisions worth keeping long-term (formatted as `<topic>: <fact>`) and ask the user whether to save them to `MEMORY.md` (or save immediately if the user explicitly asked to remember them).
3. Never fabricate owners, deadlines, or quotes that were not in the input.
