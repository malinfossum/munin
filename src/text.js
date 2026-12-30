import { readFile } from "node:fs/promises"

export class NotUtf8Error extends Error {}

// Reads UTF-8 and nothing else. In a wrong encoding, or two in one file, a
// <private> tag goes unseen. TextDecoder drops a byte order mark.
// allowBadBytes is for files a crash can cut off in the middle of a letter.
export async function readText(filePath, { allowBadBytes = false } = {}) {
	const bytes = await readFile(filePath)
	const text = decode(bytes, !allowBadBytes)
	// UTF-16 passes as UTF-8 with a NUL beside each letter.
	if (text === null || /(?:[^\0]\0){4}/.test(text)) {
		throw new NotUtf8Error(`${filePath} is not saved as UTF-8`)
	}
	return text
}

function decode(bytes, fatal) {
	try {
		return new TextDecoder("utf-8", { fatal }).decode(bytes)
	} catch (error) {
		if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return null
		throw error
	}
}
