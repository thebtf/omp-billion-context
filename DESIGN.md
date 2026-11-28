---
name: Billion Context
description: A fold journal for operators of a CPA installation.
colors:
  plane: "#f2f5f1"
  plane-2: "#e8efec"
  plane-3: "#dfe4e7"
  ink: "#1c302e"
  ink-2: "#495f5f"
  ink-3: "#495f5f"
  rule: "#bbc9ca"
  rule-strong: "#9fb2ad"
  control-line: "#667e79"
  accent: "#18665e"
  accent-2: "#104c46"
  accent-soft: "#d5e8dd"
  on-accent: "#ffffff"
  ok: "#184e37"
  bad: "#a2272b"
  warn: "#725311"
  ring: "#17655c"
  shell: "#18665e"
  shell-ink: "#ffffff"
  nav-mark: "#b7d7cf"
  shell-focus: "#ffffff"
  table-plane: "#ffffff65"
  table-head: "#d9e3e06b"
  success-plane: "#d5e8dd"
  control: "#f2f5f1"
  input: "#ffffff"
  raised: "#f2f5f1"
  disabled-ink: "#53625d"
  disabled-plane: "#e8efec"
  plane-dark: "#18191b"
  plane-2-dark: "#242629"
  plane-3-dark: "#33363a"
  ink-dark: "#f1f1ee"
  ink-2-dark: "#c4c5c8"
  ink-3-dark: "#a6a8ae"
  rule-dark: "#414348"
  rule-strong-dark: "#62656c"
  control-line-dark: "#81848c"
  accent-dark: "#8bcfce"
  accent-2-dark: "#b1e2e0"
  accent-soft-dark: "#344447"
  on-accent-dark: "#142324"
  ok-dark: "#a5d6ac"
  bad-dark: "#ffaaaa"
  warn-dark: "#e7c27c"
  ring-dark: "#b9caff"
  shell-dark: "#232528"
  shell-ink-dark: "#f4f3f0"
  nav-mark-dark: "#8bcfce"
  shell-focus-dark: "#b9caff"
  table-plane-dark: "#202123"
  table-head-dark: "#2b2d30"
  success-plane-dark: "#26382b"
  control-dark: "#2b2d30"
  input-dark: "#1c1d20"
  raised-dark: "#303236"
  disabled-ink-dark: "#a6a8ad"
  disabled-plane-dark: "#242528"
typography:
  body:
    fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: '.9375rem'
    fontWeight: 400
    lineHeight: 1.55
  journal-title:
    fontSize: '1.5rem'
    lineHeight: 1.12
    letterSpacing: '-.04em'
  savings:
    fontSize: '2rem'
    lineHeight: 1.15
    letterSpacing: '-.04em'
  model:
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace'
rounded:
  control: '2px'
spacing:
  control-gap: '.5rem'
  receipt-inset: '1.75rem'
components:
  button:
    backgroundColor: '{colors.plane}'
    rounded: '{rounded.control}'
  button-primary:
    backgroundColor: '{colors.accent}'
    rounded: '{rounded.control}'
  button-small:
    backgroundColor: '{colors.plane}'
    rounded: '{rounded.control}'
  search:
    backgroundColor: '{colors.plane}'
    rounded: '{rounded.control}'
  nav:
    textColor: '{colors.shell-ink}'
  badge:
    textColor: '{colors.ink-2}'
    padding: '.05rem .35rem'
---

# Design System: Billion Context

## Overview

**Creative North Star: "Журнал свёрток"**

The fold journal puts conversations, provider readings and fold receipts on one ruled surface. A large estimate answers how much context was saved; a separate reading answers what the provider actually reported.

**Key Characteristics:**
- A teal masthead on the light reference; a graphite masthead on the independently designed dark surface
- Tabular numerals and labeled readings
- Conversation rows paired with a dated receipt

## Colors

The light palette follows the selected activity.html. Dark mode uses neutral graphite for canvas, header, inputs, table rows and raised surfaces. A cool cyan marks actions and provider readings; sage denotes a successful fold, amber a skipped or rejected fold, rose an error. A pale periwinkle focus ring is distinct from selection. Status words and the active navigation underline remain visible without color. Theme defaults to the system and can be overridden locally at sign-in or in Settings.

**The Separate Readings Rule.** Keep estimated savings separate from provider-reported cache usage.

## Typography

Body copy uses the sans stack and tabular numerals. Model identifiers use monospace. Match CPA’s navigation and table density in both themes. At desktop width use a 24px page heading, 32px savings estimate, 24px fold receipt and 14px navigation and table text at the default browser size. Abbreviate the hero estimate with decimal k/m units, keeping the full localized number in its tooltip and accessible name. Reading labels and event times share the smaller .8rem size.

## Layout

The accepted activity sketch sets the desktop geometry: a compact full-width masthead, 54px gutters, the savings number and unit on one baseline, and a table beside a 340px fold receipt across a 36px gap. Provider readings occupy the open right side of the metric band. The host toolbar has its own reserved right-hand lane.

At 48rem and below, navigation and utilities move below the host toolbar, the metric band and the receipt stack, and the three-column overview still shows each session with its outcome and estimated saving. The full sessions directory retains its extra columns on wider screens.

## Elevation & Depth

Journal sections sit on the page plane. A stronger rule separates regions; lighter rules separate rows. Floating help uses the theme shadow. The host overlay is external chrome.

## Shapes

Buttons, segmented language controls, badges and search fields have 2px corners. Tables and metric bands use straight edges.

## Components

- **Masthead and navigation.** Language is a pressed segment. Navigation shares the green brand bar; the active link is underlined. Keyboard focus uses a 2px ring with a 2px offset.
- **Forms and notices.** Neutral buttons and search fields use a strong border. Primary actions use a filled accent. Notices use the secondary plane and wrap their text and action.
- **Provider cache.** Keep the percentage beside its heading and the individual readings beneath it. A disclosure opens the fold/replay comparison.
- **Conversation rows.** The overview lists four recent sessions in three columns: session, latest outcome, savings. The bold title stays on one line with ellipsis; the link preserves the full name. Protocol and time sit underneath. The directory and detail view retain the full information.
- **Fold receipt.** A labeled outcome precedes the large estimate. Ruled timestamp/event pairs lead to the session detail link.

## Do's and Don'ts

- Do name the denominator beside the provider percentage: input tokens for calls reporting both counts. Show read tokens, write tokens and reporting coverage separately.
- Do keep language and lock controls clear of the host overlay.
- Don’t turn an absent reading into zero.
- Don’t give the host overlay’s rounded card treatment to journal sections.
