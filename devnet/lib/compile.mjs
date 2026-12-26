import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { CONTRACTS_DIR, ROOT } from "./env.mjs";

const require = createRequire(import.meta.url);

function solFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? solFiles(p) : e.name.endsWith(".sol") ? [p] : [];
  });
}

/** 用 solc 0.8.24 编译合约目录的 src、script 和本目录的 DevConfigurator;源码未变时读取缓存 */
export function compile() {
  const sources = {};
  for (const sub of ["src", "script"]) {
    const dir = join(CONTRACTS_DIR, sub);
    if (!existsSync(dir)) throw new Error(`找不到合约源码 ${dir},可用环境变量 CONTRACTS_DIR 指定`);
    for (const f of solFiles(dir)) sources[sub + f.slice(dir.length).replaceAll("\\", "/")] = { content: readFileSync(f, "utf8") };
  }
  sources["dev/DevConfigurator.sol"] = { content: readFileSync(join(ROOT, "contracts/DevConfigurator.sol"), "utf8") };

  const hash = createHash("sha256").update(JSON.stringify(sources)).digest("hex");
  const cache = resolve(ROOT, "artifacts/contracts.json");
  if (existsSync(cache)) {
    const c = JSON.parse(readFileSync(cache, "utf8"));
    if (c.hash === hash) return c.artifacts;
  }

  const solc = require("solc");
  const input = {
    language: "Solidity",
    sources,
    settings: {
      evmVersion: "cancun",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const load = (path) => {
    const f = join(ROOT, "node_modules", path);
    return existsSync(f) ? { contents: readFileSync(f, "utf8") } : { error: `找不到 ${path}` };
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: load }));
  const errors = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));

  const artifacts = {};
  const fromOz = ["@openzeppelin/contracts/access/manager/AccessManager.sol", "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol"];
  for (const [file, units] of Object.entries(out.contracts)) {
    if (!(file in sources) && !fromOz.includes(file)) continue;
    for (const [name, c] of Object.entries(units)) artifacts[name] = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object };
  }
  mkdirSync(resolve(ROOT, "artifacts"), { recursive: true });
  writeFileSync(cache, JSON.stringify({ hash, artifacts }));
  return artifacts;
}
