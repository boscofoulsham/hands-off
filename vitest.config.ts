import { defineConfig } from "vitest/config";

// Several suites start child processes (the CLI, the sim wrapper, the markscheme agent), which can pass vitest's 5 s
// default on a busy CI runner; 30 s keeps a real hang visible without failing on a slow machine.
export default defineConfig({ test: { include: ["tests/**/*.test.ts"], testTimeout: 30_000 } });
