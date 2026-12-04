import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync("src/styles.css", "utf8");

describe("overlay do painel de membros em tablets", () => {
  it("posiciona o backdrop fora do fluxo do grid entre 641 e 1080 px", () => {
    const tabletRules = styles.match(
      /@media \(max-width: 1080px\) and \(min-width: 641px\) \{([\s\S]*?)\n\}\n\n\/\* Celular/,
    )?.[1];

    expect(tabletRules).toMatch(
      /\.drawer-backdrop\.mobile-only\s*\{\s*display:\s*block;\s*position:\s*fixed;\s*inset:\s*0;\s*z-index:\s*35;\s*\}/,
    );
  });
});
