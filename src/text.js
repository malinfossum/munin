import { readFile } from "node:fs/promises"

export class NotUtf8Error extends Error {}

// Reads UTF-8 and nothing else. In a wrong encoding, or two in one file, a
// <private> tag goes unseen. TextDecoder drops a byte order mark.
export async function readText(filePath) {
	const text = decode(await readFile(filePath))
	// UTF-16 can pass as UTF-8, with NULs between the letters.
	if (text === undefined || text.includes("\0")) {
		throw new NotUtf8Error(`${filePath} is not saved as UTF-8`)
	}
	return text
}

function decode(bytes) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
	} catch (error) {
		if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return undefined
		throw error
	}
}
