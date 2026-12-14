// Documents a simple e-signature may not suit (docs/SIGNING_PLAN.md §10.3).
// A match warns and asks; it never blocks. A safety net, not legal advice.
// [needs a lawyer for every line]

const TITLE_WORDS = ["will", "last will", "testament", "codicil", "power of attorney", "deed", "trust deed", "conveyance", "sale deed", "mortgage", "divorce", "adoption", "eviction", "foreclosure", "promissory note", "bill of exchange"];
// In body text a bare "will" is everywhere ("the parties will…"), so only the phrases.
const TEXT_WORDS = TITLE_WORDS.filter((w) => w !== "will" && w !== "deed").concat(["last will and testament", "deed of", "this deed"]);

const re = (words: string[]) => new RegExp(`\\b(${words.map((w) => w.replace(/\s+/g, "\\s+")).join("|")})\\b`, "gi");

/** The excluded-type words found in the title or the first pages' text. */
export function excludedMatches(title: string, text = ""): string[] {
	const found = new Set<string>();
	for (const m of title.matchAll(re(TITLE_WORDS))) found.add(m[1].toLowerCase().replace(/\s+/g, " "));
	for (const m of text.slice(0, 20000).matchAll(re(TEXT_WORDS))) found.add(m[1].toLowerCase().replace(/\s+/g, " "));
	return [...found];
}

export const EXCLUSION_NOTE =
	"Some documents can't be signed this way, or need more than a simple e-signature (wills, deeds, powers of attorney, property transfers, some notices and court papers, depending on the country). This check is a safety net, not legal advice.";
