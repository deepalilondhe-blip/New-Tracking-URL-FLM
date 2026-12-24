#!/usr/bin/env node
/**
 * Secure Interactive Password Setter for FLM Agent Command Center.
 * - Password input is completely HIDDEN while typing (never echoed to screen).
 * - Only an irreversible cryptographic scrypt hash (with random 16-byte salt)
 *   is stored in gitignored .env as AGENT_AUTH_HASH.
 * - Plain-text password is NEVER stored anywhere in code, git, or .env.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const ENV_PATH = path.resolve(__dirname, '..', '.env');

function askHidden(promptText) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const stdin = process.stdin;
        let value = '';

        process.stdout.write(promptText);
        if (stdin.isTTY) stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding('utf8');

        const onData = (ch) => {
            if (ch === '\n' || ch === '\r' || ch === '\u0004') {
                if (stdin.isTTY) stdin.setRawMode(false);
                stdin.removeListener('data', onData);
                process.stdout.write('\n');
                rl.close();
                resolve(value);
            } else if (ch === '\u0003') {
                process.stdout.write('\nCancelled.\n');
                process.exit(1);
            } else if (ch === '\u007f' || ch === '\b') {
                if (value.length > 0) {
                    value = value.slice(0, -1);
                    process.stdout.write('\b \b');
                }
            } else {
                value += ch;
                process.stdout.write('*');
            }
        };

        stdin.on('data', onData);
    });
}

function hashPassword(plainPassword) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(plainPassword, salt, 64).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

function verifyExistingHash(plainPassword, storedHash) {
    if (!storedHash || !storedHash.startsWith('scrypt$')) return false;
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    try {
        const derived = crypto.scryptSync(String(plainPassword || ''), parts[1], 64);
        const expected = Buffer.from(parts[2], 'hex');
        if (derived.length !== expected.length) return false;
        return crypto.timingSafeEqual(derived, expected);
    } catch (e) {
        return false;
    }
}

(async () => {
    console.log('\n🔐 ======================================================');
    console.log('🔐 FLM AGENT SECURITY — PROTECTED PASSWORD MANAGER');
    console.log('🔐 (Input is hidden; only irreversible hash is saved)');
    console.log('🔐 ======================================================\n');

    let envContent = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
    const existingMatch = envContent.match(/^AGENT_AUTH_HASH=(.+)$/m);

    // Require current master password before allowing any reset/change!
    if (existingMatch && existingMatch[1].trim().startsWith('scrypt$')) {
        const currentPw = await askHidden('Enter CURRENT FLM Agent password to authorize change: ');
        if (!verifyExistingHash(currentPw, existingMatch[1].trim())) {
            console.error('❌ Incorrect current password! Password reset DENIED.');
            process.exit(1);
        }
        console.log('✅ Current password verified.\n');
    }

    const p1 = await askHidden('Enter new FLM Agent password (min 6 chars): ');
    if (!p1 || p1.length < 6) {
        console.error('❌ Password must be at least 6 characters long.');
        process.exit(1);
    }

    const p2 = await askHidden('Confirm new password: ');
    if (p1 !== p2) {
        console.error('❌ Passwords do not match. Nothing was changed.');
        process.exit(1);
    }

    const hash = hashPassword(p1);

    if (/^AGENT_AUTH_HASH=.*$/m.test(envContent)) {
        envContent = envContent.replace(/^AGENT_AUTH_HASH=.*$/m, `AGENT_AUTH_HASH=${hash}`);
    } else {
        if (envContent.length > 0 && !envContent.endsWith('\n')) envContent += '\n';
        envContent += `\n# FLM AGENT SECURITY (Irreversible scrypt hash — plain password is NEVER stored)\nAGENT_AUTH_HASH=${hash}\n`;
    }

    fs.writeFileSync(ENV_PATH, envContent, { mode: 0o600 });
    console.log('\n✅ Master password securely hashed & saved to .env (plain text NOT stored anywhere!).');
    console.log('🔄 Restarting FLM Agent service...');

    const { execSync } = require('child_process');
    try {
        execSync('systemctl --user restart flm-agent.service', { stdio: 'inherit' });
        console.log('✅ FLM Agent is now PASSWORD-LOCKED at http://localhost:3000!\n');
    } catch (e) {
        console.log('ℹ️ Please restart FLM Agent manually if running outside systemd.\n');
    }
})();
