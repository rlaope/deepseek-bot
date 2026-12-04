# deepseek-bot desktop

A small chat window for deepseek-bot, with a 2D layered companion in a side panel who reacts to what the
conversation is really doing. Her working name is Deepseek-chan (딥싴챤).

Like `dsh`, the window is only a screen. It finds a running gateway whose deepbot row serves
`platform: 'local'` and talks to it over the same local socket, with the terminal's own connection
code (`tui/client.ts`, `tui/protocol.ts`). The conversation, its session and its memory stay in the
gateway. The window reads no credential, writes no profile and starts no gateway.

It is a package of its own (`desktop/package.json`): Electron is its development dependency, the
companion is drawn with WebGL2 directly, and the plugin still imports nothing from `node_modules`.

## Run

```sh
cd desktop
pnpm install          # Electron fetches its own binary the first time it starts
pnpm start            # builds into dist/ and opens the window
```

After a build, `pnpm exec electron . --gateway=<name>` picks a gateway by name and `--socket=<path>`
a socket directly. With no gateway running the window says so, in words, and keeps looking.

Enter sends, shift+enter is a new line, `/new` or **New chat** starts a new conversation. The last
conversation is picked up again when the window opens.

The window asks for no camera, microphone, location or notification and is given none: every permission request
and every permission check is refused but one, writing plain text to the clipboard, asked by the window's own page,
for a code block's **Copy** (`src/permission.ts`).

## What she is told

Only one thing reaches her: the phase worked out in `src/renderer/presence.ts` from the gateway's
frames and from what this window did itself.

| phase | from | what she does |
|---|---|---|
| `connecting` | no gateway yet, first attempt | rests; the panel says it is connecting |
| `offline` | the connection is lost or was never made | brows a little down, head a little tipped; the reason is in a banner above the conversation and under her |
| `idle` | nothing runs | breathes, blinks, follows the pointer |
| `composing` | text in the input box, typed within the last 1.8 s | glances toward the input box, one brow up |
| `thinking` | `typing on`, and no answer text arriving (tool calls included) | looks aside and up for a moment about every 7.5 s, mouth closed; the same size at minute ten as at second one |
| `responding` | `stream` frames of kind `text` | looks toward the reply as it is written, small slow nods |
| `done` | `typing off`, then the post marked `answer` | eyes brighten, one short nod, a smile; about three times in ten the half smile instead. Shown 2.6 s |
| `trouble` | `typing off`, then a post that is not the answer, with no stop; or an `error` frame while nothing runs | brows down, small tilt. Shown 5 s; the gateway's own message stays in the conversation and is repeated under her |
| (stop) | this window sent `cancel`, or the gateway sent `withdrawn` with `stop` | nothing: straight back to `idle`, no nod |

`done` means the turn ended with its answer. It says nothing about whether the answer is right.

The phases follow the gateway's typing frames. A deployment with `workingIndicator: false` sends none, so
there she stays `idle` through a turn and **Stop** is not offered; the conversation itself is unaffected.

The gateway stops typing first and posts second, and the socket has no "this turn failed" frame. So a
turn's end is read from the post that follows it within three seconds: the answer is `done`, any other
new message is `trouble`, and no post at all (a turn told to stay quiet) is neither. That is the one
inference here, and it is why the text of what went wrong is always shown too.

## Expressions and motions

The face (`src/renderer/character/puppet.ts`), each part set by its own number of the pose: both irises
together (they slide inside the eye opening and tuck a little under its corners; what they uncover is
eye white with a soft shadow under the lid; the highlights move with them), each upper lid (it slides
down over the eye; a blink is finished by the closed-eye picture), the lower lids (raised in the half
smile), each brow's height and their tilt, the mouth's curve, one raised corner, the press. The happy
closed eyes and wider smile of the completion moment are their own picture, blended in.

Expressions (`EXPRESSIONS` in `rig.ts`), weighted and summed so any of them mix and each eases in and out
over about a third of a second: `smile`, `curious`, `focused`, `confident`, `troubled`, over a resting
face with a faint smile.

Motions (`rig.ts`, drawn by `puppet.ts`):

- **Look.** Eyes first, then head, then chest; each later part turns less and slower, and the eyes
  give back what the head has taken. A turn of the head brings a little tilt with it. Ranges: eyes
  ±22°/±13°, head ±15°/±10° (down to 19° while it nods), tilt ±7°, chest ±5°. The flat picture takes them as one head turning: all of it
  shifts a little, a dome over the front (face and fringe together, flat across the eyes so they keep
  their shapes) shifts most, at 1.8 px of the art per degree (27 px at the 15° limit), the far cheek takes
  up the difference, and the side and back hair lag a little the other way. A nod moves the whole head
  about the neck (1.2 px per degree); a tilt turns it about the neck at seven tenths of the angle.
- **Pointer.** A 90 ms reaction time, a 6 px dead zone, eased movement. On her face the look is at
  the viewer, with both irises moving as one, and eases off after 2.6 s. A pointer that stops is
  followed for 4 s; one that leaves the window, for 0.9 s; then she goes back to her rest pose.
- **Rest pose.** The drawing itself, looking at the viewer, with the look turned a touch (2°) toward the
  app's body.
- **Life.** Breath (the body rises a little, the head rides along), a slow drift and tilt of the head
  that the eyes do not follow, blinks at uneven times (quick down, slower up), now and then two. The long
  hair, the ahoge, the fin ears and the bow at the collar trail the head and settle after one small swing.
- **Gestures.** The completion nod (under a second, eased in and out, from wherever she is looking),
  during which the look pulls on the head less.

The mouth opens only for a voice. Nothing produces one yet, so `mouthOpen` stays 0 and text arriving
never makes her talk.

## The model

One illustration, made into layers and moved by parameters, as a Live2D-style puppet of its own (no Live2D
runtime). The character is a creative direction drawn from a written brief (a whale girl: wavy navy-to-blue
hair with an ahoge, a maid headband, whale-fin ears, a navy maid dress with a white apron and a brooch bow),
generated as a picture; it is not an official design of anyone's.

`art/` holds the editable originals, each the same picture on a flat green screen at 1024x1536, head to hips:
`base.png`, `closed.png` (the eyes closed, for the blink) and `happy.png` (eyes closed in happy arcs, a
wider smile). `art/prepare.py` (Pillow and numpy) keys out the green, lines the variants up with the base,
measures everything from the pictures (the frame the panel shows, the eye openings and irises, the lid
lines, the brows, the mouth, the chin, and the ahoge, fin ears and collar bow with the point each hangs from)
and writes the layers and their landmarks to `src/renderer/avatar/` (about 0.4 MB), which the build copies
next to the page. Run it when the art changes:

```sh
/usr/bin/python3 art/prepare.py art/base.png art/closed.png art/happy.png src/renderer/avatar
```

It stops and says what it could not find (an iris, a brow, the ahoge, a variant that does not line up);
`--marks <file.json>` then takes hand marks for what it got wrong (see the script's header). A variant
redrawn by the image tool never lines up exactly: only its eyes and mouth are used, inside feathered
regions, and the base's hair is kept over them.

The panel shows her from above the ahoge to the waist (the frame `prepare.py` measures), with the hair and
dress fading out at the bottom edge. The canvas takes that frame's shape through `--avatar-aspect` on
`#stage`, set from `rig.json` when she is mounted.

## Controls

**Follow pointer**, **Less motion** (on by default when the system asks for reduced motion) and
**Hide**. Hidden, she is neither drawn nor computed. A window that is not visible stops her loop, and
one that is not focused runs it at 24 frames a second (30 with **Less motion**, focused or not). If her script or the graphics context fails,
the panel says so and the conversation goes on.

## Not done

- No voice, so no mouth movement.
- Picking a conversation up again shows its history above what the gateway sends on connecting; whether
  those two can overlap was not checked against a real interrupted turn.
- The layers are cut by a script, not by hand in a rigging tool: there is no Live2D or Inochi2D file.
  Hair hanging in front of the face is not a layer of its own, so a lid or brow under the fringe moves
  with the skin while the strands stay; the brows show only where the art shows them.
- A held half-closed lid stretches the skin above it; past half closed (only within a blink) the
  closed-eye picture takes over in a crossfade of a frame or two.
- The art has no tail and her hands are outside the frame, so neither moves.
- No attachments, model picker, sessions list or tenant switch: the terminal has those.
- Not packaged: it runs from the checkout with `pnpm start`. macOS is the only platform it was run on.

## Checks

```sh
pnpm run typecheck
pnpm test             # presence, rig, markdown and permission suites: no window, no model
pnpm run e2e          # opens the real window against test/fake-gateway.ts (SHOTS=<dir> saves pictures)
```

`test/fake-gateway.ts` speaks the socket protocol with turns scripted by a word in the message
(`fail`, `slow`, `tool`, `approve`, `ask`, `code`), so each state can be reached on demand.
