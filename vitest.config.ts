import { defineConfig } from "vitest/config";

// Root vitest config: constrain discovery to the gateway `tests/` tree so vitest
// does not scan `.worktree/` checkouts or `node_modules/`. Workspace packages
// (`packages/web`, `packages/vscode-extension`) have their own configs and run
// via `pnpm -r --if-present test` (see the root `test:all` script).
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
