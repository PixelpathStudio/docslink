// The e-sign consent and intent text (docs/SIGNING_PLAN.md §10.2), version
// 2026-12-v1. [needs a lawyer before 1.0] Any change to the words is a new
// version: `consent.accepted` records the version and the SHA-256 of the
// filled-in text the signer saw.

export const CONSENT_VERSION = "2026-12-v1";

export interface ConsentVars {
	senderName: string;
	senderEmail: string;
	title: string;
	siteName: string;
	retention: string;
}

export function consentText(v: ConsentVars) {
	const short = [
		"Sign electronically",
		`${v.senderName} (${v.senderEmail}) has asked you to sign "${v.title}" electronically through ${v.siteName}.`,
		"By ticking the box you agree to receive and sign this document electronically. We will record your email address, the times you open and sign, your IP address, browser and approximate location, and keep them with the signed document as evidence. You can ask for paper or stop at any time before you sign.",
	];
	const intent = "By selecting Sign, I adopt the signature and initials shown as my electronic signature on this document. I intend to sign it and agree to be bound by it.";
	const full = [
		"Electronic record and signature disclosure",
		`1. What you're agreeing to. ${v.senderName} will give you this document electronically and ask you to sign it electronically. Your consent covers only this document.`,
		`2. Paper instead. You can ask ${v.senderName} for a paper copy, or to sign on paper, by replying to the email you received or writing to ${v.senderEmail}. docslink charges nothing for this; ask ${v.senderName} about any charge on their side.`,
		`3. Withdrawing. You can withdraw before you sign by closing this page and telling ${v.senderName}, or by selecting Decline. Withdrawing doesn't undo a signature you have already given.`,
		`4. Keeping your details right. If your email address changes, tell ${v.senderName}.`,
		"5. What you need. A recent web browser, an email account to receive a one-time code, and a way to open PDF files to keep your copy. By continuing you confirm you can open this page and the PDF.",
		`6. Your copy. You'll get a receipt when you sign. When everyone has signed and ${v.senderName} has finished the document, you'll receive the signed PDF, a certificate of completion and an evidence file by email. You can also download them from your link for one year.`,
		`7. What we record. We record your name and email, each step you take (opening, entering the code, consenting, viewing pages, signing or declining), the time, your IP address, browser and approximate location. These are kept with the signed document as evidence for as long as ${v.senderName} keeps it (${v.retention}). ${v.senderName} is responsible for this information; contact them for access or other requests.`,
		"8. Your signature. When you select Sign, the signature and initials you adopt are your electronic signature on this document.",
	];
	return { version: CONSENT_VERSION, short, full, intent };
}
