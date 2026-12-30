import { readFile } from "node:fs/promises"

// Windows PowerShell 5.1 saves as UTF-16 with >, and puts a byte order mark
// first when it is asked for UTF-8. TextDecoder drops the mark.
export async function readText(filePath) {
	const bytes = await readFile(filePath)
	return new TextDecoder(encodingOf(bytes)).decode(bytes)
}

// UTF-16 without a mark, or appended to a UTF-8 file by >>, leaves a NUL after
// each letter. The text can't be searched, and a <private> tag in it goes unseen.
export function hasStrayUtf16(text) {
	return /(?:[^\0]\0){4}/.test(text)
}

function encodingOf([first, second]) {
	if (first === 0xff && second === 0xfe) return "utf-16le"
	if (first === 0xfe && second === 0xff) return "utf-16be"
	return "utf-8"
}
