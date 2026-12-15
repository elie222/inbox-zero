---
name: project-structure
description: Project structure and file organization guidelines
---
# Project Structure

## Web entry points

The repository uses Turborepo and pnpm. Work from the repository root. The Next.js app is in `apps/web` and shared packages are in `packages`.

- For a mailbox-specific page, follow `apps/web/app/(app)/[emailAccountId]/mail/page.tsx`. The account segment is part of the URL.
- For user-wide settings, see `apps/web/app/(app)/settings/page.tsx`. The account-specific settings route redirects there. Follow `apps/web/app/(app)/settings/SettingsPageContent.tsx` to the rendered controls.
- For account-scoped reads and writes, see `apps/web/app/api/knowledge/route.ts` and `apps/web/utils/actions/knowledge.ts`. The request and form patterns are in [fullstack-workflow](../fullstack-workflow/SKILL.md).
- For browser entry points and synthetic accounts, see `apps/web/__tests__/playwright/README.md`.
