# Oilgate Realty Calculators — Design System

Source: existing `src/index.css`, `tailwind.config.js`, `index.html`, and React components. This document records the incumbent UI for deployment work; no visual redesign is part of this change.

## 1. Visual Theme & Atmosphere

A restrained real-estate finance tool with a cool blue-gray canvas, dark navy structure, and muted gold actions. Dense calculator controls are balanced by open section spacing. The production build must preserve this visual hierarchy.

## 2. Color Palette & Roles

- Navy `#1E2D40`: main brand surface, active tabs, and focus affordance.
- Deep navy `#14202E` and light navy `#2B3D52`: supporting brand tones.
- Gold `#C8973A` and light gold `#DDB55A`: primary action emphasis and hover.
- Page background `#F4F6F9`; alternate background `#EEF1F6`.
- White `#FFFFFF`: calculator inputs and light surfaces.
- Tailwind gray scale: supporting text, borders, placeholders, and disabled states.

## 3. Typography Rules

Inter is loaded from Google Fonts at weights 400, 500, 600, 700, and 800, with `system-ui` and sans-serif fallbacks. The Tailwind type scale supplies responsive headings and body copy. Calculator labels use 12px semibold uppercase text with wider tracking; help text is 12px with tight leading.

## 4. Component Stylings

Calculator inputs are full-width white controls with a light-gray 1px border, 8px corners, 12px horizontal and about 10px vertical padding, and a navy focus border/ring. Active tabs use navy with white text and a soft shadow; inactive tabs use white, gray text, and a light border. Gold buttons use rounded corners and color transitions. Keep keyboard focus visible.

## 5. Hero Section

The page opens with a navy brand header, Oilgate Realty logo, and navigation links. The content presents the calculator collection and its task-focused sections. Preserve the existing logo and page copy.

## 6. Layout Principles

Sections use Tailwind utility spacing, centered max-width containers, and responsive grid/flex layouts. Calculator groups remain scannable and align labels, values, and controls consistently. No new container or card system is introduced for hosting changes.

## 7. Responsive Rules

The header switches from desktop navigation to a compact contact link below the `sm` breakpoint. Components use Tailwind responsive utilities for grid and stacking changes. Exact rendered widths have not been captured in this task; the build path must not alter them.

## 8. Motion & Interaction (Code-Phase Intent)

The document applies smooth anchor scrolling. Inputs and buttons transition color; focus rings communicate keyboard state. No additional motion is needed for static hosting.

## 9. Anti-Patterns (Banned)

- Do not change calculator formulas, labels, claims, or brand copy while changing deployment paths.
- Do not replace the navy and gold palette or Inter typography.
- Do not remove the visible keyboard focus state or the compact mobile navigation.
- Do not add tracking or remote storage to this static application.
