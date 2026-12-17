# Appendix Slide Handoff: How FORGE Keeps AI Answers Trustworthy

A single, self-contained package for generating one appendix slide. Hand the whole file to
a slide-generation tool or a designer. Fill in Section 2 first; everything else is ready.

---

## 1. Purpose of the slide

**Job to be done:** retire the objection *"how do you know the AI isn't making this up?"* in
about 30 seconds, without derailing the main narrative.

**Not** an architecture slide, a feature slide, or a demo. It does not teach how FORGE works.
It establishes that FORGE's answers are governed.

**Reader:** a non-technical executive during Q&A, and - just as often - a security or
compliance reviewer reading the deck cold after the meeting.

**Success criteria:**
- A 20-second read yields: *AI proposes, rules constrain, software checks, a human approves.*
- A 2-minute technical read finds nothing overstated.
- It stands alone with no presenter.

**One-sentence takeaway the slide must deliver:** the AI never writes the rules and never
approves its own work.

---

## 2. FILL THESE IN BEFORE GENERATING

| Input | Your value | Default if unknown |
|---|---|---|
| Deck file / template | `________` | - |
| Aspect ratio | `________` | 16:9 |
| Master layout to use | `________` | the deck's standard content layout |
| Brand palette (hex) | `________` | inherit theme accent colors |
| Insert after slide # | `________` | first slide of the appendix section |
| Backs up main slide # | `________` | the AI capability slide |
| Footer / logo / slide number required? | `________` | match adjacent appendix slides |
| Icon set available | `________` | theme icons; plain shapes if none |
| Include the pilot-status footnote? | `________` | **yes** (see 6.3) |

---

## 3. The generation prompt (paste this, then paste Sections 4-6 beneath it)

> Add **one new slide** to the appendix of the attached deck.
>
> **Purpose.** This is an objection-handling backup slide for executives. It answers a single
> question: how does this platform prevent the AI from producing wrong or invented answers?
> It will often be read with no presenter, so it must be self-explanatory. It is not a
> marketing slide - do not make it aspirational, and do not add benefit claims.
>
> **Match the deck.** Use the existing theme, master layout, fonts, and color palette, and
> match the footer, logo, and slide-number treatment of adjacent appendix slides. Introduce
> no new fonts, no colors outside the theme, no clip art, no photographs, and no animation.
>
> **Form.** A left-to-right process diagram on one slide. Build it from native, editable
> PowerPoint shapes and text boxes - not a single flat image - so it can be edited later.
>
> **Title:** "How FORGE Keeps AI Answers Trustworthy"
> **Subtitle:** "Four AI steps. Every one has a check behind it."
>
> **Structure.** Three bordered zones side by side, each with a header bar. Left zone is
> widest, middle zone narrowest:
> - Left: "PACE (Internal): Is this AWS service usable?" - contains steps 1, 2, 3
> - Middle: "Shared platform: the handoff" - contains step 4
> - Right: "ArchitectIQ (Customer-facing): Does this workload fit?" - contains steps 5, 6, 7
>
> Each step is a numbered row with a short bold heading, a small colored tag reading "AI",
> "No AI", or "AI + Human", and one line of protection text next to a shield icon. Use the
> supplied text **verbatim** - do not paraphrase, shorten, expand, or embellish.
>
> Draw one arrow from the left zone into the middle zone, and one from the middle zone into
> the right zone, showing that work flows left to right and crosses the boundary only there.
>
> Add a full-width bar at the bottom with the closing line, and the footnote in small text
> beneath it.
>
> **Color coding and legend.** Use theme accents to distinguish the three zones. Give the
> three tags distinct treatments - "AI" in an accent color, "No AI" in neutral gray,
> "AI + Human" in a second accent - and add a small legend reading "AI: 4 steps | No AI: 2
> steps | Human approval: 1 step". A viewer should see at a glance that not every step is AI.
>
> **Constraints.** Total text on the slide face must stay under 200 words. Audience is
> non-technical: do not add technical vocabulary that is not in the supplied text - no model
> names, no mention of schemas, vector search, embeddings, or AWS service names beyond those
> given. Ensure text meets WCAG AA contrast against its background, and add alt text to the
> diagram summarizing the flow.
>
> **Accuracy.** Sections 5 and 6 below list phrases that must not be altered and claims that
> must not be added. Treat them as hard constraints; they are the reason the slide is
> defensible.
>
> **Fallback.** If you cannot render the zoned diagram, produce the identical content as a
> three-column table - zone names as column headers, numbered steps as rows - with all text
> unchanged. Do not drop the tags, the closing line, or the footnote.

---

## 4. Content payload (verbatim - this is the source of truth)

### Zone A - `PACE (Internal): Is this AWS service usable?`

| # | Heading | Tag | Protection text |
|---|---|---|---|
| 1 | People load the rulebooks | No AI | Only human-loaded compliance rules count. No rulebook, no evaluation. |
| 2 | AI reviews one service | AI | Reads the actual rule text; must name the rule behind every finding. |
| 3 | Software checks the AI's work | No AI | Findings that name no rule are rejected, not shown. Each record is signed and dated. |

### Zone B - `Shared platform: the handoff`

| # | Heading | Tag | Protection text |
|---|---|---|---|
| 4 | Approved records are organized so they can be found | AI | Creates nothing new. Anything undocumented must be answered "UNVERIFIED". |

### Zone C - `ArchitectIQ (Customer-facing): Does this workload fit?`

| # | Heading | Tag | Protection text |
|---|---|---|---|
| 5 | AI designs the customer's solution | AI | Told to use only approved records and cite rules. Output is a draft. |
| 6 | Software re-checks the recommendation | No AI | Flags unapproved services; separates cost totals from hourly rates. |
| 7 | AI drafts the template, a person approves | AI + Human | Incomplete templates are rejected. FORGE never deploys anything itself. |

### Bottom bar (full width)

> **The AI never writes the rules and never approves its own work.** It maps services to
> rules that already exist, cites them, and software rejects findings that name no rule.

### Footnote (small text)

> *Pilot status: platform-level content filters are off by default and start in monitoring
> mode when enabled. Blocking is an explicit configuration change, not new development.*

---

## 5. Do not alter these phrases

Each is technically precise. Softening it makes the slide wrong.

- **"must name the rule behind every finding"** - citation is mechanically enforced; a finding
  without one is discarded. Never weaken to "is encouraged to cite."
- **"rejected, not shown"** - a failed check surfaces as a failed run, never as a partial answer.
- **"Creates nothing new"** (step 4) - that step reorganizes existing approved records and
  cannot introduce content.
- **"Told to use only approved records"** - this is an instruction to the model. Step 6 flags
  any recommended service that is missing from the approved-services list, but it does not
  block the recommendation. Never strengthen this to "uses only approved records."
- **"Output is a draft"** (step 5) - ArchitectIQ output is a starting point for review,
  not a validated or approved design.
- **"FORGE never deploys anything itself"** - generated templates are files for human review.
- **The "No AI" tags on steps 1, 3, and 6** - those are people and conventional software. This
  is the slide's most important visual point; do not merge them into the AI steps.

## 6. Do not add these claims

All would be inaccurate today.

1. **"Prevents hallucinations" / "guarantees accuracy."** The controls reduce and expose
   errors; they do not eliminate them.
2. **"A human approves every AI output."** Untrue. A reviewer approves each PACE evaluation
   before it is published (step 4), and a person reviews the generated template (step 7), but
   not every model output is reviewed individually.
3. **Present-tense "blocks harmful content."** The guardrail is off by default. When it is
   turned on, it starts in monitor mode, which blocks nothing. It blocks only after an
   explicit switch to enforce mode. The footnote covers this, so the footnote should stay.
4. **Any accuracy percentage, hallucination rate, or benchmark.** None has been measured.
5. **A named model, vendor benchmark, or "state of the art" framing.** Out of scope and it
   dates the slide.

---

## 7. Acceptance checklist

- [ ] One slide, in the appendix, matching adjacent slides' footer and numbering
- [ ] Native editable shapes, not a flat image
- [ ] Under 200 words on the slide face
- [ ] Three bordered zones, correct steps in each, two boundary-crossing arrows
- [ ] All seven steps tagged; legend present
- [ ] Closing line and footnote present
- [ ] Every phrase in Section 4 appears verbatim
- [ ] Nothing from Section 6 appears anywhere
- [ ] Alt text added; text passes AA contrast

---

## 8. Speaker notes (30 seconds)

> Our principle is that AI is never the source of truth. People load the compliance
> rulebooks. The AI's job is to connect a service to rules that already exist and name the
> rule behind every statement - and if it can't, the software throws the answer away rather
> than showing it. Notice that several steps here involve no AI at all: those are the checks.
> And a person, not the system, makes the final call.

**If asked "so it can't hallucinate?"**
> It can - any AI can. What we control is whether a hallucination reaches a customer
> unnoticed. A compliance finding with no rule behind it is rejected, a reviewer approves
> each evaluation before it is published, and software flags any recommended service that is
> not on the approved list. Validation failures show up as "no answer," not as a confident
> wrong answer. Everything the customer receives is a draft for a person to review.

**If asked about the footnote:**
> The filters are optional and off by default. When an operator turns them on, they start
> in monitoring mode, so a false positive cannot stop a legitimate evaluation. Blocking is a
> separate, explicit configuration setting.
