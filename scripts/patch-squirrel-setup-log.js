/**
 * Points the Squirrel installer's "Open Setup Log" button at the real log.
 *
 * Squirrel's native Setup.exe stub opens %LOCALAPPDATA%\SquirrelTemp\SquirrelSetup.log
 * from its "Installation has failed" dialog, but the Update.exe that ships with
 * electron-winstaller writes Squirrel-Install.log instead. SquirrelSetup.log is
 * therefore either missing or a stale log from another Squirrel app (Discord,
 * Teams, ...) sharing that folder, and users send us that.
 *
 * The right file name does not fit in the stub's string, so the format
 * "%s\SquirrelSetup.log" is cut to "%s": the button then opens the SquirrelTemp
 * folder itself, where Squirrel-Install.log sits. Rewriting the bytes breaks the
 * Authenticode signature Squirrel put on it, so forge.config.js's postMake signs
 * the installer again right after this.
 */

const fs = require('fs');

const LOG_FORMAT = Buffer.from('%s\\SquirrelSetup.log\0', 'utf16le');
const DIR_FORMAT = Buffer.from('%s\0', 'utf16le');

function patchSquirrelSetupLog(setupExePath) {
	const bytes = fs.readFileSync(setupExePath);
	const at = bytes.indexOf(LOG_FORMAT);
	if (at < 0 || bytes.indexOf(LOG_FORMAT, at + 1) >= 0) {
		// Fail loudly: a silent no-op would bring the misleading button back
		// unnoticed after an electron-winstaller upgrade.
		throw new Error(`[squirrel-setup-log] expected exactly one setup-log format string in ${setupExePath}`);
	}
	bytes.fill(0, at, at + LOG_FORMAT.length);
	DIR_FORMAT.copy(bytes, at);
	fs.writeFileSync(setupExePath, bytes);
	console.log(`[squirrel-setup-log] "Open Setup Log" now opens SquirrelTemp in ${setupExePath}`);
}

module.exports = { patchSquirrelSetupLog };
