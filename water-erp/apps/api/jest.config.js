module.exports = {
  moduleFileExtensions: ["js", "json", "ts"],
  rootDir: "src",
  // scripts/ 下迁移脚本的纯函数 spec（rootDir=src 之外的唯一补充根；testRegex 仍限 *.spec.ts）
  roots: ["<rootDir>", "<rootDir>/../scripts"],
  testRegex: ".*\\.spec\\.ts$",
  // 控制台日志着色在测试里一律关闭（按纯文本断言日志行的用例不随开发机环境变红）
  setupFiles: ["<rootDir>/../test/setup-unit.ts"],
  transform: {
    "^.+\\.(t|j)s$": ["ts-jest", { tsconfig: { allowJs: true } }],
  },
  collectCoverageFrom: ["**/*.(t|j)s"],
  coverageDirectory: "../coverage",
  testEnvironment: "node",
  // CI 共享 runner 较慢：PBKDF2 210k + sm-crypto 用例本地秒过、CI 可超 5s 默认值
  testTimeout: 20000,
  moduleNameMapper: {
    "^@water-erp/config$": "<rootDir>/../../../packages/config/src/index.ts",
    "^@water-erp/shared$": "<rootDir>/../../../packages/shared/src/index.ts",
    "^@water-erp/ukey$": "<rootDir>/../../../packages/ukey/src/index.ts",
    // ESM-only 依赖桩化（cuid2 → @noble/hashes 全链 ESM，ts-jest allowJs 转译不稳定）
    "^@paralleldrive/cuid2$": "<rootDir>/../test/mocks/cuid2.cjs",
  },
  // 转译 ESM 依赖：jest 默认忽略整个 node_modules，ESM-only 包(如 htmlparser2 全家)经
  // sanitize-html 引入时以原始 ESM 加载会报 "Cannot use import statement outside a module"。
  // pnpm 下包真实路径含两个 node_modules 段（.../node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>/），
  // 单正则的可选前缀会回溯误判，故拆两条互补模式：
  //   A 命中「.pnpm/<非allowlist包>@」→ 忽略；  B 命中「node_modules/<非allowlist且非.pnpm>/」→ 忽略。
  // allowlist 包(htmlparser2 全家)两条都不命中 → 交给 ts-jest 转译。
  // allowJs(仅 jest 范围) 让 ts-jest 真正编译这些 ESM .js 为 CJS，不污染 build 用 tsconfig。
  transformIgnorePatterns: [
    "node_modules/\\.pnpm/(?!(htmlparser2|entities|domelementtype|domhandler|domutils|dom-serializer|@paralleldrive\\+cuid2|@noble\\+hashes)@)",
    "node_modules/(?!(htmlparser2|entities|domelementtype|domhandler|domutils|dom-serializer|@paralleldrive/cuid2|@noble/hashes|\\.pnpm)/)",
  ],
};
