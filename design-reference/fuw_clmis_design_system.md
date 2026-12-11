---
name: "FUW-CLMIS Institutional Design System"
description: "Modern institutional laboratory management design system for Federal University Wukari Central Laboratory (FUW-CLMIS), built on deep navy authority, crisp white surfaces, and semantic scientific status clarity."
---

## Overview

The **FUW Central Laboratory Management Information System (FUW-CLMIS)** design system establishes a trustworthy, high-clarity enterprise interface for university laboratory operations, sample traceability, equipment scheduling, inventory control, and financial administration at Federal University Wukari.

- **Personality:** Authoritative, precise, calm, and accountable.
- **Target Audience:** Laboratory directors, coordinators, senior scientists, laboratory scientists, technicians, store officers, finance officers, safety officers, researchers, and students.
- **Design Style:** **Corporate / Modern Institutional Software** — clean white content surfaces over a cool neutral canvas (`#F5F7FA`), anchored by deep institutional navy (`#142B4A`) and restrained scientific teal (`#159A91`) and accent blue (`#3478C8`) highlights. No decorative gradients, neon accents, or unnecessary illustrations.

## Colors

The palette pairs authoritative institutional navy with cool neutral surfaces and strict semantic status hues. Navy anchors navigation and primary actions; scientific teal and accent blue highlight active states, data series, and laboratory workflows.

- **Primary Navy (`#142B4A`):** Sidebar brand anchor, primary action buttons, and high-emphasis institutional headers.
- **Secondary Navy (`#203F65`):** Hover states for navy controls, secondary institutional headers, and active sidebar accents.
- **Accent Blue (`#3478C8`):** Links, active navigation indicators, focus rings, and primary chart series.
- **Scientific Teal (`#159A91`):** Laboratory-specific highlights, utilization metrics, and secondary chart series.
- **Semantic Status:** Green (`#198754`), Amber (`#E5A000`), Red (`#D64545`), Blue (`#3984D6`), and Neutral Grey (`#6B7788`) are reserved strictly for operational states (approvals, stock levels, calibration status, bookings, and invoice statuses) paired with accessible container tints.

```yaml
colors:
  primary: "#142B4A"
  on-primary: "#FFFFFF"
  primary-container: "#EBF1FF"
  on-primary-container: "#021C3A"
  secondary: "#203F65"
  on-secondary: "#FFFFFF"
  secondary-container: "#D4E3FF"
  on-secondary-container: "#001C39"
  accent-blue: "#3478C8"
  scientific-teal: "#159A91"
  scientific-teal-container: "#E6F6F5"
  on-scientific-teal-container: "#00504B"
  background: "#F5F7FA"
  surface: "#FFFFFF"
  on-surface: "#202B3C"
  surface-container-low: "#F8FAFC"
  surface-container: "#F1F4F8"
  surface-container-high: "#E8EDF3"
  on-surface-variant: "#5A6577"
  secondary-text: "#6B7788"
  outline: "#E5EAF0"
  outline-strong: "#CBD5E1"
  success: "#198754"
  success-container: "#E8F5EE"
  on-success-container: "#00522F"
  warning: "#E5A000"
  warning-container: "#FFF6E0"
  on-warning-container: "#604100"
  danger: "#D64545"
  danger-container: "#FDECEC"
  on-danger-container: "#8F0D19"
  info: "#3984D6"
  info-container: "#EBF3FC"
  on-info-container: "#004883"
  neutral-badge: "#F1F4F8"
  on-neutral-badge: "#44474E"
```

## Typography

**Inter** serves as the sole UI typeface across headings, body copy, tables, and compact form labels, ensuring crisp legibility in dense institutional data views. **JetBrains Mono** is used for laboratory identifiers (`FUW-S-2026-0001`, `FUW-EQP-001`, `FUW-INV-2026-001`), timestamps, and tabular numeric columns.

```yaml
typography:
  display-md:
    fontFamily: "Inter"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 36px
    letterSpacing: -0.4px
  display-md-mobile:
    fontFamily: "Inter"
    fontSize: 24px
    fontWeight: 700
    lineHeight: 32px
    letterSpacing: -0.3px
  headline-lg:
    fontFamily: "Inter"
    fontSize: 22px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: -0.25px
  headline-md:
    fontFamily: "Inter"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.15px
  title-md:
    fontFamily: "Inter"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  body-md:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Inter"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Inter"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  label-md:
    fontFamily: "Inter"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.1px
  label-sm:
    fontFamily: "Inter"
    fontSize: 11px
    fontWeight: 600
    lineHeight: 14px
    letterSpacing: 0.4px
  mono-sm:
    fontFamily: "JetBrains Mono"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

The application uses a persistent desktop shell with a fixed, collapsible `256px` left sidebar (`72px` collapsed), a `64px` top navigation bar, and a fluid main content area (`max-w-[1440px]`) over a 12-column responsive grid. All spacing adheres strictly to a `4px`/`8px` grid.

- **Desktop (1280px–1440px):** Full sidebar visible, multi-column KPI and chart grids, wide data tables, and split calendar/detail panels.
- **Tablet (768px):** Collapsible sidebar overlay, 2-column summary grids, horizontally scrollable tables.
- **Mobile (390px):** Navigation drawer triggered from top bar, single-column stacked cards and forms, full-width primary actions.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 16px
  gutter-lg: 24px
  gutter-xl: 32px
  section: 24px
  page-margin: 24px
```

## Elevation & Depth

Hierarchy relies on **clean surface separation and subtle 1px borders (`#E5EAF0`)** rather than heavy drop shadows. White content surfaces (`#FFFFFF`) sit directly on the cool `#F5F7FA` application background. Very light ambient shadows are reserved exclusively for floating popovers, dropdown menus, confirmation modals, and slide-over panels.

## Shapes

Corners are crisp and institutional, sitting strictly between `8px` and `12px` for primary containers and controls, with `4px` for compact checkboxes/tags and `9999px` for status pills and user avatars.

```yaml
rounded:
  sm: 4px
  DEFAULT: 8px
  md: 10px
  lg: 12px
  full: 9999px
```

## Motion & Micro-interaction

Interactions are crisp, immediate, and functional. Hover and focus transitions resolve in `120ms`, while slide-over panels and modal dialogs enter with a smooth `200ms` deceleration curve. Nothing loops or animates decoratively.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 200ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- **Tone:** Professional, factual, and institutional — clear operational labels without marketing fluff or casual greetings.
- **Capitalisation:** Sentence case for page descriptions, form labels, and table headers; Title Case for navigation groups, screen titles, and status badges.
- **Terminology:** Use consistent laboratory terms across all modules (`Sample ID`, `Equipment ID`, `Invoice No.`, `Laboratory Scientist`, `Technician`, `Chain of Custody`).
- **Action Labels:** Use specific verb-object phrases (`Register Sample`, `Create Booking`, `Approve Result`, `Export CSV`, `Generate Report`) rather than generic `Submit` or `OK`.
- **Formats:** Use Nigerian Naira (`₦`) with comma-separated thousands, `YYYY-MM-DD` or `DD MMM YYYY` dates with 24-hour or explicit AM/PM timestamps, and `tabular-nums` for all numeric columns.

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Input Field** → `@components/input-field.html` — `input-field-text`, `input-field-icon`
- **Table** → `@components/table.html` — `table-standard`, `table-interactive`, `table-selectable`
