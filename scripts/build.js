#!/usr/bin/env node

/**
 * ReYohoho Twitch Quality - Build Script
 * 
 * Builds extensions for Firefox, Chromium and Userscript
 * from a single codebase.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

// Single source of truth for the version: package.json
const PKG_VERSION = require(path.join(ROOT_DIR, 'package.json')).version;

// ============================================
// BUILD FLAGS
// ============================================
const VAFT_TEST_BUTTON_ENABLED = false; // Set to true to enable VAFT test button

// Ensure dist directories exist
function ensureDir(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

// Read file content
function readFile(filePath) {
    return fs.readFileSync(filePath, 'utf-8');
}

// Write file content
function writeFile(filePath, content) {
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, content, 'utf-8');
}

// Copy file
function copyFile(src, dest) {
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
}

// Remove module.exports blocks from content
function removeModuleExports(content) {
    // Remove the entire if block for module.exports
    // Pattern: if (typeof module !== 'undefined' && module.exports) { ... }
    return content.replace(/\/\/\s*Export for different environments\s*\n\s*if\s*\(\s*typeof\s+module\s*!==\s*['"]undefined['"]\s*&&\s*module\.exports\s*\)\s*\{[\s\S]*?\n\}/g, '');
}

// Process VAFT test button placeholder
function processVaftTestButton(content, vaftEnabled) {
    const buttonHtml = vaftEnabled 
        ? `<button class="reyohoho-vaft-test-btn" id="reyohoho-vaft-test" style="display: \${vaftEnabled ? 'block' : 'none'}">
        🧪 Тест VAFT (симуляция рекламы)
      </button>`
        : '';
    
    const handlerCode = vaftEnabled
        ? `// VAFT test button handler
    if (vaftTestBtn) {
        vaftTestBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            
            // Use CustomEvent to communicate with VAFT in page context
            // This works in CSP-restricted environments (Chromium)
            window.dispatchEvent(new CustomEvent('reyohoho-vaft-simulate', { detail: { depth: 3 } }));
            console.log('[ReYohoho] VAFT simulation triggered');
            
            vaftTestBtn.textContent = '⏳ Симуляция... (30 сек)';
            vaftTestBtn.disabled = true;
            setTimeout(() => {
                vaftTestBtn.textContent = '🧪 Тест VAFT (симуляция рекламы)';
                vaftTestBtn.disabled = false;
            }, 30000);
        });
    }`
        : '';
    
    return content
        .replace('<!-- @build-vaft-test-button -->', buttonHtml)
        .replace('// @build-vaft-test-handler', handlerCode);
}

// Prepare upstream VAFT code for injection (escape for template literal)
function prepareVaftForInjection() {
    const code = readFile(path.join(SRC_DIR, 'core', 'vaft.js'));
    const marker = 'const newBlobStr = `';
    if (!code.includes(marker)) throw new Error('VAFT worker diagnostic injection point changed');
    return code.replace(marker, marker + '\n                    ${window.__rteDiagnosticWorkerSource || \'\'}');
}

function diagnosticCore() {
    return removeModuleExports(readFile(path.join(SRC_DIR, 'core', 'diagnostics.js')));
}

function buildDiagnosticPage(userscript) {
    return diagnosticCore() + '\n' + readFile(path.join(SRC_DIR, 'core', 'diagnostics-page.js'))
        + `\ntry { installDiagnosticHooks('main', ${userscript});\n`
        + `globalThis.__rteDiagnostics.record('bootstrap', { version: '${PKG_VERSION}', platform: '${userscript ? 'userscript' : 'extension'}' });\n`
        + `} catch (error) { console.warn('[ReYohoho] Diagnostics bootstrap unavailable:', error.name); }\n`;
}

function bundleDiagnostics(content, background) {
    return content.replace(background ? '// @build-diagnostics-background' : '// @build-diagnostics-content',
        diagnosticCore() + '\n' + readFile(path.join(SRC_DIR, 'core', background ? 'diagnostics-background.js' : 'diagnostics-content.js')));
}

// Escape code for embedding into a JS template literal
function escapeForTemplateLiteral(code) {
    return code
        .replace(/\\/g, '\\\\')
        .replace(/`/g, '\\`')
        .replace(/\$\{/g, '\\${');
}

// Build a content-script snippet that injects the IRC WS proxy as
// a <script> tag in the page's MAIN world (used by Firefox MV2,
// which cannot declare MAIN-world content scripts in the manifest)
function buildIrcWsProxyInjector() {
    const ircWsProxyContent = readFile(path.join(SRC_DIR, 'core', 'irc-ws-proxy.js'));
    const escaped = escapeForTemplateLiteral(ircWsProxyContent);

    return `// ============================================
// IRC WS Proxy bootstrap (injected into MAIN world)
// Must run before any Twitch script creates a WebSocket
// ============================================
(function injectIrcWsProxy() {
    try {
        const script = document.createElement('script');
        script.textContent = \`${escaped}\`;
        (document.head || document.documentElement).appendChild(script);
        script.remove();
    } catch (e) {
        console.error('[ReYohoho] Failed to inject IRC WS proxy:', e);
    }
})();

`;
}

// Firefox's isolated content script needs the same MAIN-world bootstraps as Chromium.
function buildMainWorldInjector(file) {
    const code = escapeForTemplateLiteral(file === 'diagnostics-page.js' ? buildDiagnosticPage(false)
        : removeModuleExports(readFile(path.join(SRC_DIR, 'core', file))));
    return `(function () {
    try {
        const script = document.createElement('script');
        script.textContent = \`${code}\`;
        (document.head || document.documentElement).appendChild(script);
        script.remove();
    } catch (e) { console.warn('[ReYohoho] MAIN bootstrap unavailable (${file}):', e); }
})();\n\n`;
}

// Read core/constants.js with VERSION synced from package.json.
// This VERSION is what the in-page UI panel displays.
function readConstants() {
    const constants = readFile(path.join(SRC_DIR, 'core', 'constants.js'));
    return constants.replace(
        /^(const\s+VERSION\s*=\s*)['"].*['"]\s*;?\s*$/m,
        `$1'${PKG_VERSION}';`
    );
}

// Copy a manifest.json while forcing its "version" to match package.json
function writeManifestWithVersion(srcPath, destPath) {
    const manifest = JSON.parse(readFile(srcPath));
    manifest.version = PKG_VERSION;
    writeFile(destPath, JSON.stringify(manifest, null, 2) + '\n');
}

function buildPanel() {
    return ['support.js', 'ui-panel.js'].map(file => readFile(path.join(SRC_DIR, 'core', file))).join('\n');
}

function buildRouteChecks() {
    return ['proxy-checker.js', 'route-health.js'].map(file => readFile(path.join(SRC_DIR, 'core', file))).join('\n');
}

// Build Firefox extension
function buildFirefox() {
    console.log(`Building Firefox extension (v${PKG_VERSION})...`);
    
    const firefoxDir = path.join(DIST_DIR, 'firefox');
    ensureDir(firefoxDir);
    
    // Copy manifest (version synced from package.json)
    writeManifestWithVersion(
        path.join(SRC_DIR, 'platform', 'firefox', 'manifest.json'),
        path.join(firefoxDir, 'manifest.json')
    );
    
    // Build background.js
    let backgroundContent = readFile(path.join(SRC_DIR, 'platform', 'firefox', 'background.js'));
    
    // Inline constants
    const constantsContent = readConstants();
    backgroundContent = backgroundContent.replace('// @build-include ../core/constants.js', () => constantsContent);
    
    // Inline proxy checker
    const proxyCheckerContent = buildRouteChecks();
    backgroundContent = backgroundContent.replace('// @build-include ../core/proxy-checker.js', () =>
        proxyCheckerContent + '\n' + readFile(path.join(SRC_DIR, 'core', 'tab-routes.js')));
    
    backgroundContent = bundleDiagnostics(backgroundContent, true);
    writeFile(path.join(firefoxDir, 'background.js'), removeModuleExports(backgroundContent));
    
    // Build content.js
    let contentContent = readFile(path.join(SRC_DIR, 'content.js'));
    
    // Inline all core modules
    const constants = readConstants();
    let uiPanel = buildPanel();
    uiPanel = processVaftTestButton(uiPanel, VAFT_TEST_BUTTON_ENABLED);
    
    contentContent = contentContent
        .replace('// @build-include core/constants.js', constants)
        .replace('// @build-include core/ui-panel.js', () => uiPanel);
    
    // For Firefox: use inline script injection
    const vaftForInjection = prepareVaftForInjection();
    const escapedVaft = vaftForInjection
        .replace(/\\/g, '\\\\')
        .replace(/`/g, '\\`')
        .replace(/\$\{/g, '\\${');
    
    const firefoxVaftInjection = `script.textContent = \`${escapedVaft}\`;`;
    contentContent = contentContent.replace('// @build-vaft-injection', firefoxVaftInjection);
    
    // Remove module exports
    contentContent = bundleDiagnostics(contentContent, false);
    contentContent = removeModuleExports(contentContent);

    // Prepend IRC WS proxy injector so it runs before Twitch's bundle.
    // Firefox MV2 can't declare a MAIN-world content script in the manifest,
    // so we inject a <script> tag at document_start instead.
    contentContent = buildMainWorldInjector('diagnostics-page.js') + buildIrcWsProxyInjector() + buildMainWorldInjector('player-recovery.js')
        + buildMainWorldInjector('live-stability.js') + contentContent;

    writeFile(path.join(firefoxDir, 'content.js'), contentContent);
    
    // Copy styles
    copyFile(
        path.join(SRC_DIR, 'core', 'styles.css'),
        path.join(firefoxDir, 'styles.css')
    );

    // Copy static assets (sponsor icon, etc.)
    copyFile(
        path.join(SRC_DIR, 'static', 'tubernet.png'),
        path.join(firefoxDir, 'static', 'tubernet.png')
    );
    
    console.log('Firefox extension built successfully!');
    return firefoxDir;
}

// Build Chromium extension
function buildChromium() {
    console.log(`Building Chromium extension (v${PKG_VERSION})...`);
    
    const chromiumDir = path.join(DIST_DIR, 'chromium');
    ensureDir(chromiumDir);
    
    // Copy manifest (version synced from package.json)
    writeManifestWithVersion(
        path.join(SRC_DIR, 'platform', 'chromium', 'manifest.json'),
        path.join(chromiumDir, 'manifest.json')
    );
    
    // Build background.js
    let backgroundContent = readFile(path.join(SRC_DIR, 'platform', 'chromium', 'background.js'));
    
    // Inline constants
    const constantsContent = readConstants();
    backgroundContent = backgroundContent.replace('// @build-include ../core/constants.js', () => constantsContent);
    
    // Inline proxy checker
    const proxyCheckerContent = buildRouteChecks();
    backgroundContent = backgroundContent.replace('// @build-include ../core/proxy-checker.js', () =>
        proxyCheckerContent + '\n' + readFile(path.join(SRC_DIR, 'core', 'tab-routes.js')));
    
    // Remove module exports
    backgroundContent = removeModuleExports(backgroundContent);
    
    backgroundContent = bundleDiagnostics(backgroundContent, true);
    writeFile(path.join(chromiumDir, 'background.js'), backgroundContent);
    
    // Build VAFT as separate file for Chromium.
    // Loaded as MAIN-world content script via manifest at document_start —
    // this guarantees the fetch/Worker hooks are installed BEFORE Twitch's
    // bundle starts (no async <script src> race). Old approach (script tag
    // injection from content.js) had a ~150ms window during which Twitch
    // could fetch /integrity and /gql un-hooked, causing all backup player
    // types to return ad-laden tokens (black screen on prerolls).
    const vaftCode = prepareVaftForInjection();

    const chromiumVaftBundle = `(function(){
try {
    if (typeof localStorage === 'undefined' || localStorage.getItem('reyohoho_vaft_enabled') !== 'true') {
        return;
    }
} catch (e) { return; }
${vaftCode}
})();`;
    writeFile(path.join(chromiumDir, 'vaft.js'), chromiumVaftBundle);

    writeFile(path.join(chromiumDir, 'diagnostics-page.js'), buildDiagnosticPage(false));
    writeFile(path.join(chromiumDir, 'player-recovery.js'), readFile(path.join(SRC_DIR, 'core', 'player-recovery.js')));
    writeFile(path.join(chromiumDir, 'live-stability.js'), removeModuleExports(readFile(path.join(SRC_DIR, 'core', 'live-stability.js'))).trimEnd() + '\n');

    // Copy IRC WebSocket URL rewriter (runs in MAIN world via manifest)
    copyFile(
        path.join(SRC_DIR, 'core', 'irc-ws-proxy.js'),
        path.join(chromiumDir, 'irc-ws-proxy.js')
    );
    
    // Build content.js
    let contentContent = readFile(path.join(SRC_DIR, 'content.js'));
    
    // Inline all core modules
    const constants = readConstants();
    let uiPanel = buildPanel();
    uiPanel = processVaftTestButton(uiPanel, VAFT_TEST_BUTTON_ENABLED);
    
    contentContent = contentContent
        .replace('// @build-include core/constants.js', constants)
        .replace('// @build-include core/ui-panel.js', () => uiPanel);

    // For Chromium: vaft.js is registered as a MAIN-world content_script in
    // the manifest, so it loads synchronously at document_start before any
    // Twitch code runs. The script-tag injection here is now a no-op — we
    // mark as initialised and bail out before touching the DOM. Toggling
    // the panel still requires a page reload (same behaviour as before)
    // because the manifest entry checks localStorage.reyohoho_vaft_enabled
    // at script start.
    contentContent = contentContent.replace(
        '// @build-vaft-injection',
        `vaftInitialized = true; return; // vaft.js is loaded as MAIN-world content script via manifest`
    );
    
    // Remove module exports
    contentContent = bundleDiagnostics(contentContent, false);
    contentContent = removeModuleExports(contentContent);
    
    writeFile(path.join(chromiumDir, 'content.js'), contentContent);
    
    // Copy styles
    copyFile(
        path.join(SRC_DIR, 'core', 'styles.css'),
        path.join(chromiumDir, 'styles.css')
    );

    // Copy static assets (sponsor icon, etc.)
    copyFile(
        path.join(SRC_DIR, 'static', 'tubernet.png'),
        path.join(chromiumDir, 'static', 'tubernet.png')
    );
    
    console.log('Chromium extension built successfully!');
    return chromiumDir;
}

// Build Userscript
function buildUserscript() {
    console.log(`Building Userscript (v${PKG_VERSION})...`);
    
    const userscriptDir = path.join(DIST_DIR, 'userscript');
    ensureDir(userscriptDir);
    
    // Read header (contains proxy interceptor and IIFE start)
    let header = readFile(path.join(SRC_DIR, 'platform', 'userscript', 'header.js'));
    // Sync @version from package.json
    header = header.replace(
        /^(\/\/\s*@version\s+).*$/m,
        `$1${PKG_VERSION}`
    );
    // Skip embedded players (including sidebar previews) before diagnostics or proxy checks start.
    let userscript = header.replace('// ==/UserScript==', () =>
        `// ==/UserScript==

(function () {
    if (location.hostname === 'player.twitch.tv' && window.self !== window.top) return;

` + buildDiagnosticPage(true) + '\n' + readConstants() + '\n');
    userscript += '\n\n';

    // Inline IRC WS proxy. Userscripts with @grant none run in the page's
    // MAIN world, so the WebSocket wrapper installs directly without any
    // <script> tag injection.
    userscript += readFile(path.join(SRC_DIR, 'core', 'irc-ws-proxy.js'));
    userscript += '\n\n';
    userscript += readFile(path.join(SRC_DIR, 'core', 'player-recovery.js'));
    userscript += '\n\n';
    userscript += removeModuleExports(readFile(path.join(SRC_DIR, 'core', 'live-stability.js')));
    userscript += '\n\n';
    
    // Add styles injection (using DOM, not GM_addStyle since we use @grant none)
    const styles = readFile(path.join(SRC_DIR, 'core', 'styles.css'));
    const escapedStyles = styles.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
    userscript += `// Inject styles when DOM is ready
(function injectStyles() {
    const style = document.createElement('style');
    style.textContent = \`${escapedStyles}\`;
    if (document.head) {
        document.head.appendChild(style);
    } else {
        document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style));
    }
})();

`;
    

    // Route checks shared with the backgrounds (the header's findBestProxy uses them)
    userscript += buildRouteChecks();
    userscript += '\n\n';
    
    // Add UI Panel
    let uiPanelCode = buildPanel();
    uiPanelCode = processVaftTestButton(uiPanelCode, VAFT_TEST_BUTTON_ENABLED);
    userscript += uiPanelCode;
    userscript += '\n\n';
    
    // Add main script (modified for userscript)
    let mainScript = readFile(path.join(SRC_DIR, 'content.js'));
    
    // Remove build includes
    mainScript = mainScript
        .replace('// @build-include core/constants.js', '')
        .replace('// @build-include core/ui-panel.js', '')
        .replace('// @build-diagnostics-content', readFile(path.join(SRC_DIR, 'core', 'diagnostics-content.js')));
    
    // For Userscript: use inline script injection (same as Firefox)
    const vaftForInjection = prepareVaftForInjection();
    const escapedVaft = vaftForInjection
        .replace(/\\/g, '\\\\')
        .replace(/`/g, '\\`')
        .replace(/\$\{/g, '\\${');
    
    const userscriptVaftInjection = `script.textContent = \`${escapedVaft}\`;`;
    mainScript = mainScript.replace('// @build-vaft-injection', userscriptVaftInjection);
    
    userscript += mainScript + '\n})();\n';
    
    // Remove module exports
    userscript = removeModuleExports(userscript);
    
    writeFile(path.join(userscriptDir, 'reyohoho-twitch.user.js'), userscript);
    
    console.log('Userscript built successfully!');
    return userscriptDir;
}

// Create ZIP archive
function createZip(sourceDir, outputPath) {
    console.log(`Creating ZIP: ${outputPath}`);
    
    try {
        // Remove existing zip
        if (fs.existsSync(outputPath)) {
            fs.unlinkSync(outputPath);
        }
        
        // Create zip using system zip command - archive files directly without parent folder
        const absoluteOutputPath = path.resolve(outputPath);
        
        execSync(`cd "${sourceDir}" && zip -r "${absoluteOutputPath}" .`, { stdio: 'inherit' });
        
        console.log(`ZIP created: ${outputPath}`);
    } catch (error) {
        console.error(`Error creating ZIP: ${error.message}`);
        console.log('Skipping ZIP creation (zip command not available)');
    }
}

// Main build function
function build(target) {
    console.log('='.repeat(50));
    console.log('ReYohoho Twitch Quality - Build Script');
    console.log('='.repeat(50));
    
    const targets = target ? [target] : ['firefox', 'chromium', 'userscript'];
    
    for (const t of targets) {
        switch (t) {
            case 'firefox':
                const firefoxDir = buildFirefox();
                createZip(firefoxDir, path.join(DIST_DIR, 'firefox.zip'));
                break;
            case 'chromium':
                const chromiumDir = buildChromium();
                createZip(chromiumDir, path.join(DIST_DIR, 'chromium.zip'));
                break;
            case 'userscript':
                buildUserscript();
                break;
            default:
                console.error(`Unknown target: ${t}`);
        }
    }
    
    console.log('='.repeat(50));
    console.log('Build complete!');
    console.log('='.repeat(50));
}

// Parse command line arguments
const args = process.argv.slice(2);
const target = args[0];

build(target);
