---
name: Billion Context
description: A fold journal for operators of a CPA installation.
colors:
  accent: "#18665e"
  accent-2: "#104c46"
  on-accent: "#ffffff"
  shell: "#18665e"
  plane: "#f2f5f1"
  plane-2: "#e8efec"
  plane-3: "#dfe4e7"
  ink: "#1c302e"
  ink-2: "#495f5f"
  ink-3: "#495f5f"
  rule: "#bbc9ca"
  rule-strong: "#9fb2ad"
  ring: "#19766a"
  ok: "#184e37"
  bad: "#a2272b"
  accent-dark: "#7dc8af"
  accent-2-dark: "#a7dfcb"
  on-accent-dark: "#10231b"
  shell-dark: "#194c44"
  plane-dark: "#141e1c"
  plane-2-dark: "#20312d"
  plane-3-dark: "#232b30"
  ink-dark: "#e4eee9"
  ink-2-dark: "#b4c6bd"
  ink-3-dark: "#a2b6ab"
  rule-dark: "#354a40"
  rule-strong-dark: "#647c6e"
  ring-dark: "#a5ddc4"
  ok-dark: "#a7dfbf"
  bad-dark: "#e8908c"
typography:
  body:
    fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: '.9375rem'
    fontWeight: 400
    lineHeight: 1.55
  journal-title:
    fontSize: '2.8125rem'
    lineHeight: 1.12
    letterSpacing: '-.04em'
  savings:
    fontSize: '4rem'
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
    textColor: '{colors.ink-2}'
  badge:
    textColor: '{colors.ink-2}'
    padding: '.05rem .35rem'
---

# Design System: Billion Context

## Overview

**Creative North Star: "Журнал свёрток"**

The fold journal puts conversations, provider readings and fold receipts on one ruled surface. A large estimate answers how much context was saved; a separate reading answers what the provider actually reported.

**Key Characteristics:**
- A dark teal masthead in both schemes
- Tabular numerals and labeled readings
- Conversation rows paired with a dated receipt

## Colors

Teal marks the active navigation underline, selected language, links and provider percentage. In dark mode the accent becomes mint, with dark ink on filled selections. The masthead retains white lettering. Success and error colors accompany text; muted ink carries timestamps and reading labels.

**The Separate Readings Rule.** Keep estimated savings separate from provider-reported cache usage.

## Typography

Body copy uses the sans stack and tabular numerals. Model identifiers use monospace. At desktop width the savings estimate is the largest number, followed by the fold receipt (2.625rem) and provider percentage (1.45rem). Reading labels and event times share the smaller .8rem size.

## Layout

The accepted activity sketch sets the desktop geometry: a full-width green masthead (79px at 1440px), 54px gutters, the savings number and unit on one baseline, and a table beside a 340px fold receipt across a 36px gap. Provider readings occupy the open right side of the metric band. The host toolbar has its own reserved right-hand lane.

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
