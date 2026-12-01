---
name: daily-brief
description: Synthesize today's priorities, recent daily notes, MEMORY.md context, and HEARTBEAT checklist into a crisp briefing.
triggers: [daily brief, morning brief, 오늘 브리핑, 아침 브리핑, 데일리 브리프, 오늘 할 일 정리, 每日简报]
---

# Daily Brief

Produce a concise, high-signal personal briefing for the user based only on verified workspace files.

## Steps
1. Read `MEMORY.md`, today's and yesterday's `memory/YYYY-MM-DD.md` (if present), and `HEARTBEAT.md` (if present).
2. Summarize in three tight sections:
   - **Focus / Priorities**: active goals, deadlines, or decisions from recent notes.
   - **Recent Updates**: concrete changes or open threads from the last 24–48 hours.
   - **Follow-ups**: checklist items or unresolved blockers that need a decision.
3. Keep the entire brief under 15 lines. Never invent facts or dates not present in workspace files; if a section has nothing to report, omit it.
