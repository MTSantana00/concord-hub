import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync("src/styles.css", "utf8");

describe("overlay do painel de membros em tablets", () => {
  const tabletRules = styles.match(
    /@media \(max-width: 1080px\) and \(min-width: 641px\) \{([\s\S]*?)\n\}\n\n\/\* Celular/,
  )?.[1];

  it("posiciona o backdrop fora do fluxo do grid entre 641 e 1080 px", () => {
    expect(tabletRules).toMatch(
      /\.drawer-backdrop\.mobile-only\s*\{\s*display:\s*block;\s*position:\s*fixed;\s*inset:\s*0;\s*z-index:\s*35;/,
    );
  });

  it("usa um scrim preto translúcido e mantém a cor no hover, sem herdar o accent do botão", () => {
    const backdropRule = tabletRules?.match(/\.drawer-backdrop\.mobile-only\s*\{([^}]*)\}/)?.[1];
    const hoverRule = tabletRules?.match(/\.drawer-backdrop\.mobile-only:hover:not\(:disabled\)\s*\{([^}]*)\}/)?.[1];

    expect(backdropRule).toMatch(/background:\s*rgba\(0,\s*0,\s*0,\s*0\.6\)/);
    expect(backdropRule).not.toMatch(/background:\s*var\(--accent\)/);
    expect(backdropRule).toMatch(/box-shadow:\s*none/);
    expect(hoverRule).toMatch(/background:\s*rgba\(0,\s*0,\s*0,\s*0\.6\)/);
  });
});
