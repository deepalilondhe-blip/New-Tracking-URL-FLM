/**
 * Shared natural-language device & browser profile parser for FLM Agent chat commands.
 * Understands prompts like:
 *   - "run etr headed i phone 17 pro"
 *   - "run ftd headed iphone"
 *   - "run ftd headed android" / "samsung" / "pixel"
 *   - "run ftd headed tab" / "tablet" / "ipad"
 *   - "run ftd headed mac" / "macbook" / "safari"
 *   - "run ftd headed windows" / "desktop"
 */
function parseRunDeviceProfile(promptText) {
    const msg = (promptText || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const isHeaded = !msg.includes('headless');
    const isMultiDevice = /\b(3\s*devices?|multi[\s-]*device|all\s*devices?)\b/i.test(msg);

    // Detect requested browser preference
    let requestedBrowser = 'chromium';
    if (/\b(safari|webkit)\b/i.test(msg)) requestedBrowser = 'webkit';
    else if (/\bfirefox\b/i.test(msg)) requestedBrowser = 'firefox';

    // Detect device profile
    const isIPadOrTablet = /\b(i\s*pad|ipad|tablet|tab)\b/i.test(msg);
    const isAndroid = /\b(android|pixel|samsung|galaxy|oneplus|redmi|xiaomi)\b/i.test(msg);
    const isIPhone = /\b(i\s*phone|iphone|ios)\b/i.test(msg);
    const isMobileGeneric = /\b(mobile|phone)\b/i.test(msg);
    const isMac = /\b(mac|macbook|macos|osx)\b/i.test(msg);
    const isWindows = /\b(windows|win11|win10)\b/i.test(msg);

    let viewport = 'desktop';
    let label = 'Mac - Device';
    let deviceDesc = 'Mac Desktop (1280×800)';

    if (isIPadOrTablet) {
        viewport = 'tablet';
        label = 'iPad Pro 11';
        deviceDesc = 'iPad Pro 11 Tablet (1024×720 Landscape, iPadOS Touch)';
    } else if (isAndroid) {
        viewport = 'mobile';
        label = 'Android - Pixel 7';
        deviceDesc = 'Android Pixel 7 (412×915, Android Touch)';
    } else if (isIPhone || isMobileGeneric) {
        viewport = 'mobile';
        // Detect specific iPhone model if mentioned (e.g., "i phone 17 pro", "iphone 16 pro max")
        const modelMatch = msg.match(/i\s*phone\s*(\d+(?:\s*(?:pro\s*max|pro|plus|mini))?)/i);
        label = modelMatch
            ? `iPhone ${modelMatch[1].replace(/\s+/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase())}`
            : 'iPhone 17 Pro';
        deviceDesc = `${label} (430×932, iOS 18 Touch)`;
    } else if (isMac) {
        viewport = 'desktop';
        label = requestedBrowser === 'firefox'
            ? 'Mac - Firefox'
            : requestedBrowser === 'webkit'
                ? 'Mac - Safari'
                : 'Mac - Device';
        deviceDesc = `${label} (1440×900, macOS)`;
    } else if (isWindows) {
        viewport = 'desktop';
        label = requestedBrowser === 'firefox' ? 'Windows - Firefox' : 'Windows - Chrome';
        deviceDesc = `${label} (1366×768, Windows)`;
    } else if (requestedBrowser === 'webkit') {
        viewport = 'desktop';
        label = 'Mac - Safari';
        deviceDesc = 'Mac - Safari (1440×900, macOS)';
    } else if (requestedBrowser === 'firefox') {
        viewport = 'desktop';
        label = 'Desktop - Firefox';
        deviceDesc = 'Desktop - Firefox (1280×800)';
    }

    return {
        isHeaded,
        isMultiDevice,
        viewport,
        label,
        deviceDesc,
        requestedBrowser
    };
}

module.exports = { parseRunDeviceProfile };
