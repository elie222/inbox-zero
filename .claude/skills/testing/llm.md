# LLM Testing Guidelines

Tests for LLM-related functionality should follow these guidelines to ensure consistency and reliability.

## Test File Structure

1. Place live AI regression tests in `apps/web/__tests__/ai-regression/`:

   ```
   apps/web/__tests__/ai-regression/
   │ └── your-feature.test.ts
   │ └── another-feature.test.ts
   └── ...
   ```

   Use `apps/web/__tests__/eval/` for benchmark-style eval suites that rely on the shared eval helpers, model matrix, or judge utilities.

2. Basic test file template:

   ```typescript
   import { describe, expect, test, vi, beforeEach } from "vitest";
   import { yourFunction } from "@/utils/ai/your-feature";

// Run with: pnpm -F inbox-zero-ai test-ai ai-regression/your-feature

   vi.mock("server-only", () => ({}));

   const TIMEOUT = 15_000;

   // Skip tests unless explicitly running AI tests
   const isAiTest = process.env.RUN_AI_TESTS === "true";

   describe.runIf(isAiTest)("yourFunction", () => {
     beforeEach(() => {
       vi.clearAllMocks();
     });

     test("test case description", async () => {
       // Test implementation
     });
   }, TIMEOUT);
   ```

## Helper Functions

1. Always create helper functions for common test data:

   ```typescript
   function getUser() {
     return {
       email: "user@test.com",
       aiModel: null,
       aiProvider: null,
       aiApiKey: null,
       about: null,
     };
   }

   function getTestData(overrides = {}) {
     return {
       // Default test data
       ...overrides,
     };
   }
   ```

2. Unless a test is specifically about model selection or user AI overrides, keep user-level AI settings at `null`:

   ```typescript
   function getUser() {
     return {
       email: "user@test.com",
       aiModel: null,
       aiProvider: null,
       aiApiKey: null,
     };
   }
   ```

   Do not pin fixtures to a specific provider/model for normal LLM behavior tests. That should exercise the app's default/global AI selection path.

## Test Cases

1. Include these standard test cases:

   - Happy path with expected input
   - Error handling
   - Edge cases (empty input, null values)
   - Different user configurations
   - Various input formats

2. Example test structure:

   ```typescript
   test("successfully processes valid input", async () => {
     const result = await yourFunction({
       input: getTestData(),
       user: getUser(),
     });
     expect(result).toBeDefined();
   });

   test("handles errors gracefully", async () => {
     const result = await yourFunction({
       input: getTestData({ invalid: true }),
       user: getUser(),
     });
     expect(result.error).toBeDefined();
   });
   ```

## Best Practices

1. Set appropriate timeouts for LLM calls:

   ```typescript
   const TIMEOUT = 15_000;
   test("handles long-running LLM operations", async () => {
     // ...
   }, TIMEOUT);
   ```

2. Use descriptive console.debug for generated content:

   ```typescript
   console.debug("Generated content:\n", result.content);
   ```

3. Do not mock the LLM call. We want to call the actual LLM in these tests.

4. Test both AI and non-AI paths:
   ```typescript
   test("returns unchanged when no AI processing needed", async () => {
     const input = getTestData({ requiresAi: false });
     const result = await yourFunction(input);
     expect(result).toEqual(input);
   });
   ```

5. Use existing helpers from `@/__tests__/helpers.ts`:
  - `getEmailAccount(overrides?)` - Creates EmailAccountWithAI objects
  - `getEmail(overrides?)` - Creates EmailForLLM objects  
  - `getRule(instructions, actions?)` - Creates rule objects
  - `getMockMessage(options?)` - Creates mock message objects
  - `getMockExecutedRule(options?)` - Creates executed rule objects

  Always prefer using existing helpers over creating custom ones.

## Running Tests

Run AI tests with:

   ```bash
   pnpm -F inbox-zero-ai test-ai ai-regression/your-feature
   ```

## Eval Tests

For cross-model comparison and LLM-as-judge evaluation, see [eval.md](eval.md).

## Prompt and Eval Separation

- Do not tune prompts to match exact eval wording
- If an eval exposes a failure, address the underlying behavior in a general way
- Deterministic logic is acceptable for real product rules, not as a shortcut around weak model reasoning
