![Three screens put together: the mood panel on the left, the example editor on the top right, and one judgement on the live page at the bottom right](detail.png)

> It is called **mood** because a mood is not still water: it is the surface a single line of yours ripples, the rings spreading and then settling again.

# What it does

| | |
|---|---|
| **Nine axes** | affection, joy, shyness, pride, being moved, sadness, nervousness, dissatisfaction, jealousy — 0–100 each, drifting back over time |
| **Two passes** | a quick pass for whether, which, how strong; only the unsure ones (irony, puns, memes, ambiguity) get a second call that fills in the mood and the basis |
| **Taught by examples** | not keywords — examples. 24 starters ship inside; edit them in the panel, and the closer they match how you talk, the better it reads |
| **Cites its basis** | every judgement says which example it followed; when none fits it says "no example" and what was missing |
| **Says when it can't** | unsure means "can't tell", never a made-up score; parse failures, unreadable lines and "none" never cost points |
| **Long text is cut** | a message over 150 characters is read only up to there; B's reply rides along at 120 — no spending on pasted code and long explanations |
| **No verdicts about you** | the live page's normal mode shows only what B itself said; the judge's retelling of A sits under Advanced |
| **Visible** | a local panel: axes (read-only) / live judgements / examples; Advanced adds rules, tests, anomalies, revisions |
| **One call saved** | when the first pass already says "none" or gives a verdict, the second call never happens |

# Feeding it examples

The 24 built-in samples are only a starter. It judges whether a sentence matches *your* habits — that part only you can teach.

- **From the chat**: click the ＋ next to the mood line under a reply; the sentence lands in the library.
- **From the live page**: each judgement has a ＋ that brings the context and the original judgement along.
- **Fill in both ends**: the heaviest line (insults, telling someone to leave) and the most intimate one matter more than a hundred average ones. Without them a medium complaint reads as heavy, and a close line reads as light.
- **Takes effect immediately**: the next message uses it, no restart. The library holds at most 30; beyond that, new sentences go to the test set.

# What it can't do

The nine axes are a projection: you see the outline, not the grain. In "you're not very smart", the surface is contempt, one layer down is "how did you burn this many tokens and still fail", and under that might be "I actually want you to get it right" — it reads "sad + resigned" and stops there. That bottom layer is out of reach. It is the boundary of every quantified approach, and we don't pretend otherwise.

# What you need

- **DSH and a working model**: it uses whatever DSH is already using — no extra key.
- Judging sends the message text to that model (at most two calls per message). All state stays local in `~/.dsh`; set `"logRaw": false` in `mood-config.json` to store masked text.
- Thresholds, coefficients and drift rates stay locked in 0.1.0 and may open gradually in later releases.

Project home: https://github.com/Thomas114-xi/dsh-mood
