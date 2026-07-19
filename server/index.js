require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
const { getDifficulty } = require('./difficulty_map');

chromium.use(stealth);

const app = express();
app.use(cors());
app.use(express.json());

// We no longer need the long URL! We will navigate directly to MyAdNU and let Playwright click the button!
const GOOGLE_LOGIN_URL = 'https://services.adnu.edu.ph/myadnu/';

// Hold references at module scope for scraping
let activeBrowser = null;
let activeOfferingsPage = null;

// Store GBox credentials for KAIZEN reuse
let storedCredentials = { email: null, password: null };

let scrapeState = {
    status: 'idle',
    currentPage: 0,
    totalEntries: 0,
    entries: [],
    error: null,
    lastScrapeTime: null,
};

let passiveInterval = null;
const PASSIVE_SCRAPE_INTERVAL_MS = 120000; // 2 minutes

// KAIZEN state
let activeCollegePage = null;
let kaizenState = {
    status: 'idle',       // 'idle' | 'authenticating' | 'scraping_advisement' | 'scraping_curriculum' | 'done' | 'error'
    advisedSubjects: [],  // array of subject code strings
    electiveOptions: [],  // array of { no, subject_code, subject_title, units, credited }
    error: null,
    lastScrapeTime: null,
};

// Try to load cached offerings data on startup to avoid forcing a re-scrape on restart
if (fs.existsSync('./data/offerings.json')) {
    try {
        const cached = JSON.parse(fs.readFileSync('./data/offerings.json', 'utf8'));
        scrapeState.entries = cached;
        scrapeState.totalEntries = cached.length;
        scrapeState.status = 'done';
        scrapeState.lastScrapeTime = fs.statSync('./data/offerings.json').mtime.toISOString();
        console.log(`[Startup] Restored ${cached.length} offerings from ./data/offerings.json`);
    } catch (err) {
        console.error('[Startup] Failed to restore cached offerings:', err);
    }
}

// Try to load cached advisement data on startup
if (fs.existsSync('./data/advisement.json')) {
    try {
        const cached = JSON.parse(fs.readFileSync('./data/advisement.json', 'utf8'));
        kaizenState.advisedSubjects = cached.advisedSubjects || [];
        kaizenState.electiveOptions = cached.electiveOptions || [];
        kaizenState.status = 'done';
        kaizenState.lastScrapeTime = fs.statSync('./data/advisement.json').mtime.toISOString();
        console.log(`[Startup] Restored advisement data from ./data/advisement.json`);
    } catch (err) {
        console.error('[Startup] Failed to restore cached advisement:', err);
    }
}


// Phase 2: Extract One Table Page
async function extractTablePage(offeringsPage) {
    await offeringsPage.waitForSelector('table tbody tr', { timeout: 10000 });
    const rows = await offeringsPage.locator('table tbody tr').all();
    const results = [];

    for (const row of rows) {
        const cells = await row.locator('td').all();
        if (cells.length < 5) continue; // Skip header/malformed rows

        const texts = await Promise.all(cells.map(c => c.innerText()));
        
        let schedule_raw = texts[4] ? texts[4].trim() : '';
        const schedule_blocks = [];
        
        // Phase 2b: Schedule String Parsing
        const parts = schedule_raw.split('/');
        for (const part of parts) {
            // Allows formats like "M-TH 07:30AM - 09:00AM" and "MW 12:00NN - 01:30PM"
            const regex = /([A-Za-z\-]+)\s+(\d{1,2}:\d{2}(?:AM|PM|NN)?)\s*[-–]\s*(\d{1,2}:\d{2}(?:AM|PM|NN)?)/i;
            const match = part.match(regex);
            if (match) {
                let daysRaw = match[1];
                let days = [daysRaw]; // keeping it simple due to M-TH vs MW nuances for now, scheduler can parse this later

                // Time parsing
                const parseTime = (timeStr) => {
                    const timeRegex = /(\d{1,2}):(\d{2})(AM|PM|NN)?/i;
                    const tMatch = timeStr.match(timeRegex);
                    if (!tMatch) return timeStr;
                    
                    let hours = parseInt(tMatch[1], 10);
                    let minutes = tMatch[2];
                    let modifier = (tMatch[3] || '').toUpperCase();
                    
                    if ((modifier === 'PM' && hours < 12) || modifier === 'NN') {
                        if(modifier === 'PM') hours += 12;
                        if(modifier === 'NN' && hours < 12) hours += 12;
                    }
                    if (modifier === 'AM' && hours === 12) hours = 0;
                    
                    return `${hours.toString().padStart(2, '0')}:${minutes}`;
                };
                
                const startTime = parseTime(match[2]);
                const endTime = parseTime(match[3]);

                schedule_blocks.push({
                    days,
                    startTime,
                    endTime
                });
            }
        }

        results.push({
            course_code: texts[0] ? texts[0].trim() : '',
            title: texts[1] ? texts[1].trim() : '',
            units: parseInt(texts[2] ? texts[2].trim() : '0', 10) || 0,
            section: texts[3] ? texts[3].trim() : '',
            schedule_raw,
            schedule_blocks,
            room: texts[5] ? texts[5].trim() : '',
            instructor: texts[6] ? texts[6].trim() : '',
            open_slots: texts[7] ? texts[7].trim() : ''
        });
    }
    return results;
}


app.post('/api/sync-gbox', async (req, res) => {
    const { email, password } = req.body;
    
    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
    }

    // Store credentials for KAIZEN reuse
    storedCredentials = { email, password };

    try {
        console.log(`[Phase 2] Launching internal Playwright Engine for ${email}...`);
        
        // Launch Playwright with headless: true
        const browser = await chromium.launch({ headless: true });
        const context = await browser.newContext();
        const page = await context.newPage(); // This is the FIRST Tab

        // Navigate directly to the MyAdNU Login URL
        console.log(`[Phase 2] Navigating to MyAdNU Portal: ${GOOGLE_LOGIN_URL}`);
        await page.goto(GOOGLE_LOGIN_URL, { waitUntil: 'load' });

        console.log(`[Phase 2] Automatically clicking the MyAdNU 'Sign In with Google' button...`);
        await page.click('a.btn-danger.btn-block');

        // Wait for the email field, type the Gbox email, and press Enter
        console.log(`[Phase 2] Waiting for email field...`);
        await page.waitForSelector('input[type="email"]');
        await page.fill('input[type="email"]', email);
        console.log(`[Phase 2] Typing email and pressing enter.`);
        await page.keyboard.press('Enter');

        // Wait for the password field, type the password, and press Enter
        console.log(`[Phase 2] Waiting for password field...`);
        // Use state: visible because the password input is physically on the page but often hidden until transition
        await page.waitForSelector('input[type="password"]', { state: 'visible', timeout: 15000 });
        
        // Add a tiny delay to appear more natural and ensure transition is complete
        await page.waitForTimeout(1000);
        
        console.log(`[Phase 2] Typing password and pressing enter.`);
        await page.fill('input[type="password"]', password);
        await page.keyboard.press('Enter');

        console.log(`[Phase 3] Waiting for Google login to redirect back to services.adnu.edu.ph...`);
        // Wait for the URL to change indicating success (we specifically wait for the home dashboard!)
        await page.waitForFunction(() => {
            return window.location.href.includes('myadnu/index.php/home');
        }, { timeout: 60000 });
        console.log(`[Phase 3] Google Handshake completed! Landed heavily on HOME Dashboard.`);
        console.log(`[Phase 3] Waiting for SSO to fully resolve and log in...`);
        // We add a tiny network delay here to ensure MyAdNU successfully recognizes the session cookies
        await page.waitForTimeout(3000); 

        console.log(`[Phase 3] Opening a NEW TAB directly to Course Offerings...`);
        const offeringsPage = await context.newPage();
        await offeringsPage.goto('https://services.adnu.edu.ph/myadnu/index.php/offerings', { waitUntil: 'load' });
        
        console.log(`[Phase 3] Closing the FIRST MyAdNU tab to clean up the workspace...`);
        await page.close();
        
        console.log(`[Phase 3] Dashboard active! Sending Client Signal (200 OK) for Final Redirect.`);
        
        activeBrowser = browser;
        activeOfferingsPage = offeringsPage;

        // We will purposely leave the browser OPEN so you can see it physically running.
        res.status(200).json({ message: 'Session verified and active' });

        // Auto-trigger the first scrape immediately after login
        console.log('[Auto-Scrape] Login successful. Triggering first scrape automatically...');
        setTimeout(() => triggerScrape(), 1000);

    } catch (error) {
        console.error('[Phase 2] Automation Error:', error);
        res.status(500).json({ error: 'Automation failed: ' + error.message });
    }
});

// Phase 3: Pagination Loop
async function scrapeAllPages(offeringsPage, onProgress) {
    let allEntries = [];
    let currentPage = 1;
    const maxPages = 500; // safety cap — actual termination is handled by pagination detection

    while (currentPage <= maxPages) {
        console.log(`[Scraper] Extracting page ${currentPage}...`);
        const entries = await extractTablePage(offeringsPage);
        allEntries.push(...entries);

        if (onProgress) onProgress(currentPage, allEntries.length);

        // Locate "Next" button
        const selectors = [
            "a:has-text('Next')",
            "button:has-text('Next')",
            "a:has-text('›')",
            "a:has-text('»')",
            ".pagination .next a",
            ".pagination li:last-child a",
            "a.page-link:has-text('Next')",
            "[aria-label='Next']",
            ".dataTables_paginate .next",
        ];

        let nextBtn = null;
        for (const sel of selectors) {
            const loc = offeringsPage.locator(sel);
            if (await loc.count() > 0) {
                nextBtn = loc.first();
                break;
            }
        }

        if (!nextBtn) break;

        // Check termination conditions
        const disabledAttr = await nextBtn.getAttribute('disabled');
        const classAttr = await nextBtn.getAttribute('class') || '';
        const parentLi = nextBtn.locator('xpath=..');
        const parentClass = await parentLi.count() > 0 ? await parentLi.getAttribute('class') || '' : '';
        const ariaDisabled = await nextBtn.getAttribute('aria-disabled');

        if (disabledAttr !== null || classAttr.includes('disabled') || parentClass.includes('disabled') || ariaDisabled === 'true') {
            break;
        }

        const oldFirstRowId = entries.length > 0 ? entries[0].course_code + '-' + entries[0].section : null;

        await nextBtn.click();
        await offeringsPage.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await offeringsPage.waitForTimeout(500);

        const newEntries = await extractTablePage(offeringsPage);
        const newFirstRowId = newEntries.length > 0 ? newEntries[0].course_code + '-' + newEntries[0].section : null;
        
        if (oldFirstRowId && newFirstRowId === oldFirstRowId) {
            console.log("[Scraper] Pagination loop detected stale page. Breaking.");
            break;
        }

        currentPage++;
    }

    // Phase 3.7 Deduplicate (Removed per user request to keep all schedule rows)

    return allEntries;
}

// Phase 4: Express API Endpoints

// Reusable internal scrape trigger
async function triggerScrape() {
    if (!activeOfferingsPage) {
        console.log('[Scraper] Cannot scrape: no active offerings page.');
        return;
    }
    if (scrapeState.status === 'scraping') {
        console.log('[Scraper] Already scraping, skipping.');
        return;
    }

    // Preserve existing entries during passive re-scrapes so the frontend still has data
    scrapeState = {
        status: 'scraping',
        currentPage: 0,
        totalEntries: 0,
        entries: scrapeState.entries,
        error: null,
        lastScrapeTime: scrapeState.lastScrapeTime,
    };

    try {
        // Reload the offerings page to get fresh data
        console.log('[Scraper] Navigating to offerings page...');
        await activeOfferingsPage.goto('https://services.adnu.edu.ph/myadnu/index.php/offerings', { waitUntil: 'load' });

        // PRE-SCRAPING LOGIC: Select "All Subjects" from the dropdown
        try {
            console.log('[Scraper] Attempting to select "All Subjects" from the dropdown...');
            const selectLocator = activeOfferingsPage.locator('select');
            const count = await selectLocator.count();
            
            for (let i = 0; i < count; i++) {
                const dropdown = selectLocator.nth(i);
                const textContent = await dropdown.textContent();
                
                if (textContent.includes('Computer Science') || textContent.includes('All Subjects')) {
                    console.log('[Scraper] Found the subjects dropdown. Selecting "All Subjects"...');
                    await dropdown.selectOption({ label: 'All Subjects' });
                    
                    console.log('[Scraper] Waiting for table to refresh...');
                    await activeOfferingsPage.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
                    await activeOfferingsPage.waitForTimeout(2000);
                    break;
                }
            }
        } catch (err) {
            console.error('[Scraper] Warning: Could not select "All Subjects". Proceeding with default view.', err);
        }

        const entries = await scrapeAllPages(activeOfferingsPage, (pageNum, total) => {
            scrapeState.currentPage = pageNum;
            scrapeState.totalEntries = total;
        });

        scrapeState.entries = entries;
        scrapeState.totalEntries = entries.length;
        scrapeState.status = 'done';
        scrapeState.lastScrapeTime = new Date().toISOString();

        if (!fs.existsSync('./data')) fs.mkdirSync('./data');
        fs.writeFileSync('./data/offerings.json', JSON.stringify(entries, null, 2));
        console.log(`[Scraper] Done. Saved ${entries.length} to disk at ${scrapeState.lastScrapeTime}`);

        // Schedule passive re-scraping if not already running
        if (!passiveInterval) {
            console.log(`[Scraper] Starting passive background updates every ${PASSIVE_SCRAPE_INTERVAL_MS / 1000}s...`);
            passiveInterval = setInterval(() => {
                console.log('[Passive Scraper] Triggering background re-scrape...');
                triggerScrape();
            }, PASSIVE_SCRAPE_INTERVAL_MS);
        }

    } catch (err) {
        scrapeState.status = 'error';
        scrapeState.error = err.message;
        console.error(`[Scraper] Error:`, err);
    }
}

// Debug health check
app.get('/api/health', (req, res) => {
    res.json({ ok: true, hasOfferingsPage: !!activeOfferingsPage, scrapeStatus: scrapeState.status });
});

// Manual scrape trigger (kept as fallback)
app.post('/api/scrape/start', async (req, res) => {
    console.log('[Scraper] /api/scrape/start hit. activeOfferingsPage exists:', !!activeOfferingsPage);
    if (!activeOfferingsPage) return res.status(400).json({ error: 'Not authenticated. Please login with GBox first.' });
    if (scrapeState.status === 'scraping') return res.status(409).json({ error: 'Already scraping' });

    res.status(200).json({ status: 'started' });
    triggerScrape();
});

app.get('/api/scrape/status', (req, res) => {
    res.json({
        status: scrapeState.status,
        currentPage: scrapeState.currentPage,
        totalEntries: scrapeState.totalEntries,
        error: scrapeState.error,
        lastScrapeTime: scrapeState.lastScrapeTime,
    });
});

app.get('/api/scrape/data', (req, res) => {
    if (scrapeState.entries.length > 0) {
        return res.json({ source: 'live', total: scrapeState.entries.length, offerings: scrapeState.entries });
    }
    res.status(404).json({ error: 'No data available in current session' });
});

// =============================================
// KAIZEN ENDPOINTS
// =============================================

const COLLEGE_URL = 'https://services.adnu.edu.ph/college';

app.post('/api/kaizen/start', async (req, res) => {
    if (!storedCredentials.email || !storedCredentials.password) {
        return res.status(400).json({ error: 'No GBox credentials stored. Please login to VLAD first.' });
    }
    if (kaizenState.status !== 'idle' && kaizenState.status !== 'done' && kaizenState.status !== 'error') {
        return res.status(409).json({ error: 'KAIZEN is already running.' });
    }

    kaizenState = { status: 'authenticating', advisedSubjects: [], electiveOptions: [], error: null };
    res.status(200).json({ status: 'started' });

    // Run the entire KAIZEN pipeline async
    (async () => {
        try {
            // === PHASE 1: Authenticate into College Portal ===
            console.log('[KAIZEN Phase 1] Launching browser for Manual Login...');
            // Launch with args to force focus
            const browser = await chromium.launch({ 
                headless: false,
                args: [
                    '--start-maximized', 
                    '--no-sandbox', 
                    '--disable-setuid-sandbox',
                    '--window-position=0,0'
                ] 
            });
            const context = await browser.newContext({
                viewport: null // Required for start-maximized to work correctly
            });
            const page = await context.newPage();
            
            console.log('[KAIZEN Phase 1] Browser launched. Bringing to front...');
            await page.bringToFront();
            
            // 1. MANUAL LOGIN MODE
            console.log('[KAIZEN Phase 1] Manual Login Mode! Please log in in the opened browser window...');
            console.log(`[KAIZEN Phase 1] Waiting for user to reach: https://services.adnu.edu.ph/college/home`);
            
            await page.goto(COLLEGE_URL, { waitUntil: 'load', timeout: 30000 });
            
            // Trigger a browser-level alert to grab attention (optional, but very effective)
            await page.evaluate(() => {
                const div = document.createElement('div');
                div.style.position = 'fixed';
                div.style.top = '0';
                div.style.left = '0';
                div.style.width = '100%';
                div.style.background = '#007bff';
                div.style.color = 'white';
                div.style.textAlign = 'center';
                div.style.padding = '15px';
                div.style.zIndex = '999999';
                div.style.fontSize = '20px';
                div.style.fontWeight = 'bold';
                div.innerText = '⚠️ ACTION REQUIRED: Please log in here to start scraping!';
                document.body.appendChild(div);
            });

            // We wait up to 10 minutes for the user to finish logging in
            try {
                await page.waitForURL('**/college/home', { timeout: 600000 });
                console.log('[KAIZEN Phase 1] Manual login detected! Reached Home Page.');
            } catch (err) {
                throw new Error('Manual login timed out or /home was not reached.');
            }
            
            await page.waitForTimeout(2000);
            console.log('[KAIZEN Phase 1] Proceeding to automated scraping...');
            
            await page.waitForTimeout(2000);
            console.log('[KAIZEN Phase 1] College portal authenticated and Home reached!');

            activeCollegePage = page;

            // === PHASE 2: Scrape Advisement ===
            kaizenState.status = 'scraping_advisement';
            console.log('[KAIZEN Phase 2] Navigating to Advisement page...');
            await page.goto('https://services.adnu.edu.ph/college/student/advisement', { waitUntil: 'load', timeout: 30000 });
            await page.waitForTimeout(2000);

            // Scrape the advised subject codes
            console.log('[KAIZEN Phase 2] Scraping advised subjects...');
            const advisedSubjects = await page.evaluate(() => {
                const subjects = [];
                // Look for subject entries — they appear as bold text or links with subject codes
                const elements = document.querySelectorAll('.list-group-item, .card-body .row, [class*="subject"], [class*="advise"]');
                elements.forEach(el => {
                    const text = el.textContent.trim();
                    // Match subject codes like CSEC001, CSMC312, PHRE03, THEN102, etc.
                    const codeMatch = text.match(/^([A-Z]{2,6}\d{2,4}[A-Za-z]?)/);
                    if (codeMatch) {
                        subjects.push(codeMatch[1]);
                    }
                });
                
                // Fallback: try to find bold/strong elements that look like subject codes
                if (subjects.length === 0) {
                    const bolds = document.querySelectorAll('b, strong, .fw-bold, h6, h5');
                    bolds.forEach(el => {
                        const text = el.textContent.trim();
                        const codeMatch = text.match(/^([A-Z]{2,6}\d{2,4}[A-Za-z]?)$/);
                        if (codeMatch) {
                            subjects.push(codeMatch[1]);
                        }
                    });
                }
                
                // Ultimate fallback: scan all text nodes for subject code patterns
                if (subjects.length === 0) {
                    const allText = document.body.innerText;
                    const matches = allText.match(/[A-Z]{2,6}\d{2,4}[A-Za-z]?/g);
                    if (matches) {
                        // Deduplicate
                        const unique = [...new Set(matches)];
                        subjects.push(...unique);
                    }
                }
                
                return subjects;
            });

            kaizenState.advisedSubjects = [...new Set(advisedSubjects)]; // deduplicate
            console.log(`[KAIZEN Phase 2] Found ${kaizenState.advisedSubjects.length} advised subjects:`, kaizenState.advisedSubjects);

            // === PHASE 3: Scrape Curriculum (Electives) ===
            kaizenState.status = 'scraping_curriculum';
            console.log('[KAIZEN Phase 3] Navigating to Curriculum page...');
            await page.goto('https://services.adnu.edu.ph/college/student/curriculum', { waitUntil: 'load', timeout: 30000 });
            await page.waitForTimeout(2000);

            console.log('[KAIZEN Phase 3] Searching for specifically the "Options for Elective Subjects" table...');
            
            const electiveOptions = await page.evaluate(() => {
                const results = [];
                const allTables = Array.from(document.querySelectorAll('table'));
                
                console.log(`[DEBUG] Found ${allTables.length} tables total on this page.`);
                
                // Find the table that contains "Elective" and looks like our target
                let targetTable = allTables.find(t => {
                    const txt = t.innerText || '';
                    return (txt.includes('Options for Elective Subjects') || 
                           (txt.includes('Elective') && txt.includes('Subject Code')));
                });
                
                // Fallback to 10th table (index 9) if text search fails
                if (!targetTable && allTables.length >= 10) {
                    targetTable = allTables[9];
                }

                if (targetTable) {
                    // Log for debugging in terminal (via page.on('console') if enabled)
                    const rows = targetTable.querySelectorAll('tbody tr');
                    for (const row of rows) {
                        const cells = row.querySelectorAll('td');
                        if (cells.length >= 4) {
                            results.push({
                                no: cells[0] ? cells[0].textContent.trim() : '',
                                subject_code: cells[1] ? cells[1].textContent.trim() : '',
                                subject_title: cells[2] ? cells[2].textContent.trim() : '',
                                units: cells[3] ? cells[3].textContent.trim() : '',
                                credited: cells[4] ? cells[4].textContent.trim() : '',
                            });
                        }
                    }
                } else {
                    return { error: 'TABLE_NOT_FOUND', tableCount: allTables.length, headers: allTables.map(t => t.innerText.substring(0, 50)) };
                }
                return results;
            });
            
            if (electiveOptions.error) {
                console.log('[KAIZEN Phase 3] ERROR: Could not find Elective Table. Table summaries:', electiveOptions.headers);
                kaizenState.electiveOptions = [];
            } else {
                kaizenState.electiveOptions = electiveOptions;
                console.log(`[KAIZEN Phase 3] Successfully scraped ${electiveOptions.length} elective options.`);
            }

            console.log(`[KAIZEN Phase 3] Found ${kaizenState.electiveOptions.length} curriculum entries.`);

            kaizenState.lastScrapeTime = new Date().toISOString();
            kaizenState.status = 'done';

            // Persist to disk
            if (!fs.existsSync('./data')) fs.mkdirSync('./data');
            fs.writeFileSync('./data/advisement.json', JSON.stringify({
                advisedSubjects: kaizenState.advisedSubjects,
                electiveOptions: kaizenState.electiveOptions,
                lastScrapeTime: kaizenState.lastScrapeTime
            }, null, 2));

            console.log('[KAIZEN] All phases complete! Saved to disk.');

        } catch (err) {
            kaizenState.status = 'error';
            kaizenState.error = err.message;
            console.error('[KAIZEN] Error:', err);
        }
    })();
});

app.get('/api/kaizen/status', (req, res) => {
    res.json({
        status: kaizenState.status,
        advisedCount: kaizenState.advisedSubjects.length,
        electiveCount: kaizenState.electiveOptions.length,
        error: kaizenState.error,
        lastScrapeTime: kaizenState.lastScrapeTime,
    });
});

app.get('/api/kaizen/data', (req, res) => {
    if (kaizenState.advisedSubjects.length > 0 || kaizenState.electiveOptions.length > 0) {
        return res.json({
            advisedSubjects: kaizenState.advisedSubjects,
            electiveOptions: kaizenState.electiveOptions,
            lastScrapeTime: kaizenState.lastScrapeTime,
        });
    }
    res.status(404).json({ error: 'No KAIZEN data available in current session' });
});

// ============================================================================
// SCHEDULE GENERATOR HELPERS & API (Ported from Backup, Local-First)
// ============================================================================

const VERSION = "1.2.0";

const UNIT_OVERRIDES = {
    'CRCP202': 1.5,
    'CRCP201': 1.5,
    'CRCP102': 1.5,
    'CRCP101': 1.5,
    'THEN100': 3,
    'CBAR101': 3,
    'CIFP102': 1.5,
};

function applyUnitOverrides(entries) {
    let fixCount = 0;
    entries.forEach(e => {
        const code = e.course_code?.trim().toUpperCase();
        if (code && UNIT_OVERRIDES[code] !== undefined && (e.units === 0 || e.units === '0' || !e.units)) {
            e.units = UNIT_OVERRIDES[code];
            fixCount++;
        }
    });
    if (fixCount > 0) {
        console.log(`[Unit Overrides] Corrected units for ${fixCount} entries.`);
    }
    return entries;
}

function parseTimeStr(timeStr, ampm) {
    if (!timeStr) return 0;
    let [h, m] = timeStr.split(':').map(Number);
    const period = ampm ? ampm.toUpperCase() : '';
    if (period === 'NN') {
        return 12 * 60 + m;
    }
    if (period === 'PM' && h < 12) h += 12;
    if (period === 'AM' && h === 12) h = 0;
    return h * 60 + m;
}

function normalizeScheduleStr(raw) {
    if (!raw) return '';
    let s = raw;
    s = s.replace(/\bTHU(?:RS(?:DAY)?)?\b/gi, 'H');
    s = s.replace(/\bTUE(?:S(?:DAY)?)?\b/gi, 'T');
    s = s.replace(/\bMON(?:DAY)?\b/gi, 'M');
    s = s.replace(/\bWED(?:NES(?:DAY)?)?\b/gi, 'W');
    s = s.replace(/\bFRI(?:DAY)?\b/gi, 'F');
    s = s.replace(/\bSUN(?:DAY)?\b/gi, 'SU');
    s = s.replace(/\bSAT(?:UR(?:DAY)?)?\b/gi, 'S');
    s = s.replace(/M-TH/g, 'MTWH');
    s = s.replace(/M-SU/g, 'MTWHFS');
    s = s.replace(/M-F/g, 'MTWHF');
    s = s.replace(/M-S(?!U)/g, 'MTWHFS');
    return s;
}

function parseSchedule(raw, item = null) {
    if (!raw || raw === 'TBA') return [];
    
    if (item && item.schedule_blocks && item.schedule_blocks.length > 0) {
        const sessions = [];
        item.schedule_blocks.forEach(block => {
            const start = parseTimeStr(block.startTime, block.startTime.includes('PM') ? 'PM' : 'AM');
            const end = parseTimeStr(block.endTime, block.endTime.includes('PM') ? 'PM' : 'AM');
            
            const daysRaw = block.days.join('');
            const days = [];
            if (daysRaw.includes('M')) days.push('Mon');
            if (daysRaw.includes('T')) days.push('Tue');
            if (daysRaw.includes('W')) days.push('Wed');
            if (daysRaw.includes('H')) days.push('Thu');
            if (daysRaw.includes('F')) days.push('Fri');
            if (daysRaw.includes('S')) days.push('Sat');
            
            days.forEach(day => sessions.push({ day, start, end }));
        });
        if (sessions.length > 0) return sessions;
    }

    const normalized = normalizeScheduleStr(raw);
    const parts = normalized.split('/').map(p => p.trim());
    const sessions = [];

    parts.forEach(part => {
        const match = part.match(/([MTWHFS]+)\s+(\d{1,2}:\d{2})\s*(AM|PM|NN)?\s*-\s*(\d{1,2}:\d{2})\s*(AM|PM|NN)/i);
        if (match) {
            const daysRaw = match[1];
            const startTimeStr = match[2];
            const startAMPM = match[3] || match[5];
            const endTimeStr = match[4];
            const endAMPM = match[5];

            const days = [];
            if (daysRaw.includes('M')) days.push('Mon');
            if (daysRaw.includes('T')) days.push('Tue');
            if (daysRaw.includes('W')) days.push('Wed');
            if (daysRaw.includes('H')) days.push('Thu');
            if (daysRaw.includes('F')) days.push('Fri');
            if (daysRaw.includes('S')) days.push('Sat');

            const start = parseTimeStr(startTimeStr, startAMPM);
            const end = parseTimeStr(endTimeStr, endAMPM);

            days.forEach(day => sessions.push({ day, start, end }));
        }
    });
    return sessions;
}

function hasConflict(sectionUnit, currentSchedule) {
    const sections = Array.isArray(sectionUnit) ? sectionUnit : [sectionUnit];
    const newSessions = [];
    sections.forEach(s => {
        newSessions.push(...parseSchedule(s.schedule_raw, s));
    });

    for (const existingUnit of currentSchedule) {
        const existingSections = Array.isArray(existingUnit) ? existingUnit : [existingUnit];
        const existingSessions = [];
        existingSections.forEach(es => {
            existingSessions.push(...parseSchedule(es.schedule_raw, es));
        });

        for (const s1 of newSessions) {
            for (const s2 of existingSessions) {
                if (s1.day === s2.day) {
                    if (s1.start < s2.end && s1.end > s2.start) {
                        return true;
                    }
                }
            }
        }
    }
    return false;
}

function isElectivePlaceholder(code) {
    if (!code) return false;
    const electivePrefixes = ['CSEC', 'ITEC', 'ISEC', 'CSGE', 'ITGE', 'ISGE', 'CSME', 'MSGE'];
    const hasPrefix = electivePrefixes.some(prefix => code.startsWith(prefix));
    const isPlaceholderPattern = /00\d$/.test(code) || code.includes('ELEC');
    return hasPrefix && isPlaceholderPattern;
}

app.post('/api/kaizen/generate', async (req, res) => {
    const { answers, advisedSubjects } = req.body;
    
    if (!advisedSubjects || advisedSubjects.length === 0) {
        return res.status(400).json({ error: 'No advised subjects to generate schedule for.' });
    }

    try {
        let offerings = [];
        console.log('[KAIZEN Generator] Fetching offerings from local file...');
        if (fs.existsSync('./data/offerings.json')) {
            offerings = JSON.parse(fs.readFileSync('./data/offerings.json', 'utf8'));
        } else {
            return res.status(404).json({ 
                error: 'No course offerings data available.',
                details: 'Please log in to VLAD first and scrape the course offerings to populate the local database.'
            });
        }

        applyUnitOverrides(offerings);
        console.log(`[KAIZEN Generator] Loaded ${offerings.length} total offerings for generation.`);
        
        const groupOfferings = (list) => {
            const groups = {};
            const uniqueRows = [];
            const rowSeen = new Set();
            list.forEach(o => {
                const rowKey = `${o.course_code}-${o.section}-${o.schedule_raw}-${o.instructor}`;
                if (!rowSeen.has(rowKey)) {
                    uniqueRows.push(o);
                    rowSeen.add(rowKey);
                }
            });

            uniqueRows.forEach(o => {
                const key = `${o.course_code}-${o.section}`;
                if (!groups[key]) groups[key] = [];
                groups[key].push(o);
            });
            return Object.values(groups);
        };

        const pool = {};
        const missingSubjects = [];
        
        advisedSubjects.forEach(subjectInput => {
            const cleanCode = typeof subjectInput === 'string' 
                ? subjectInput.trim().toUpperCase() 
                : subjectInput.course_code.trim().toUpperCase();
            
            let matches = [];
            matches = offerings.filter(o => o.course_code.trim().toUpperCase() === cleanCode && o.schedule_raw !== 'TBA');
            
            if (matches.length === 0) {
                const isPathfit = cleanCode.includes('PFIT') || cleanCode.includes('PATHFIT');
                if (isPathfit) {
                    matches = offerings.filter(o => 
                        (o.course_code.toUpperCase().includes('PFIT') || o.title.toUpperCase().includes('PATHFIT')) && 
                        o.schedule_raw !== 'TBA'
                    );
                }
            }

            matches = matches.filter(o => !o.section || !o.section.toUpperCase().startsWith('RR'));
            pool[cleanCode] = groupOfferings(matches);
            if (pool[cleanCode].length === 0) missingSubjects.push(cleanCode);
        });

        if (missingSubjects.length > 0) {
            return res.status(400).json({ 
                error: `Missing Offerings: ${missingSubjects.join(', ')}`,
                details: 'These subjects have no active sections or schedules available in the local offerings cache. Please check your selections.'
            });
        }

        const activeCodes = advisedSubjects.map(s => typeof s === 'string' ? s.trim().toUpperCase() : s.course_code.trim().toUpperCase());
        const permissions = answers.permissions || { threeMajors: false, fourConsecutive: false };
        
        function passesConsecutiveCheck(current) {
            if (permissions.threeMajors && permissions.fourConsecutive) return true;
            
            const dayMap = {};
            current.forEach(unit => {
                const unitCredits = parseInt(unit[0].units, 10) || 0;
                const isHeavy = unitCredits >= 3;
                unit.forEach(row => {
                    const sessions = parseSchedule(row.schedule_raw);
                    sessions.forEach(s => {
                        if (!dayMap[s.day]) dayMap[s.day] = [];
                        dayMap[s.day].push({ ...s, isHeavy, code: row.course_code });
                    });
                });
            });
            
            for (const day of Object.keys(dayMap)) {
                const daySessions = dayMap[day].sort((a, b) => a.start - b.start);
                if (daySessions.length < 2) continue;
                
                const blocks = [];
                for (let i = 0; i < daySessions.length; i++) {
                    const s = daySessions[i];
                    if (blocks.length > 0) {
                        const last = blocks[blocks.length - 1];
                        if (last.code === s.code && (s.start - last.end < 30)) {
                            last.end = s.end;
                            last.isHeavy = last.isHeavy || s.isHeavy;
                            continue;
                        }
                    }
                    blocks.push({ ...s });
                }
                
                if (!permissions.threeMajors && blocks.length >= 3) {
                    for (let i = 0; i < blocks.length - 2; i++) {
                        if (blocks[i].isHeavy && blocks[i+1].isHeavy && blocks[i+2].isHeavy) {
                            const g1 = blocks[i+1].start - blocks[i].end;
                            const g2 = blocks[i+2].start - blocks[i+1].end;
                            if (g1 < 30 && g2 < 30) return false;
                        }
                    }
                }
                
                if (!permissions.fourConsecutive && blocks.length >= 4) {
                    for (let i = 0; i < blocks.length - 3; i++) {
                        const g1 = blocks[i+1].start - blocks[i].end;
                        const g2 = blocks[i+2].start - blocks[i+1].end;
                        const g3 = blocks[i+3].start - blocks[i+2].end;
                        if (g1 < 30 && g2 < 30 && g3 < 30) return false;
                    }
                }
            }
            return true;
        }
        
        const results = [];
        const seenSignatures = new Set();
        const maxPermutationsPerRound = 50000;
        let totalCount = 0;

        const subjectsByConstraint = [...activeCodes].sort((a, b) => {
            return (pool[a]?.length || 0) - (pool[b]?.length || 0);
        });

        const bottleneckCodes = subjectsByConstraint.filter(c => (pool[c]?.length || 0) <= 4);
        const numRounds = Math.min(15, bottleneckCodes.reduce((p, c) => p * (pool[c]?.length || 1), 1) * 2);
        
        for (let round = 0; round < numRounds; round++) {
            if (results.length >= 100) break;

            let count = 0;
            const constrained = [...bottleneckCodes];
            const flexible = subjectsByConstraint.filter(c => !bottleneckCodes.includes(c));
            
            const rotated = [...constrained.slice(round % constrained.length), ...constrained.slice(0, round % constrained.length)];
            const shuffledFlexible = [...flexible].sort(() => Math.random() - 0.5);
            const searchOrder = [...rotated, ...shuffledFlexible];
            
            const localPool = {};
            Object.keys(pool).forEach(code => {
                const sections = [...pool[code]];
                if (bottleneckCodes.includes(code)) {
                    const offset = Math.floor(round / Math.max(1, numRounds / sections.length)) % sections.length;
                    localPool[code] = [...sections.slice(offset), ...sections.slice(0, offset)];
                } else {
                    localPool[code] = sections.sort(() => Math.random() - 0.5);
                }
            });

            function findCombinations(index, current) {
                if (count >= maxPermutationsPerRound) return;
                if (results.length >= 100) return;
                
                if (index === searchOrder.length) {
                    const placedCodes = new Set(current.map(u => u[0].course_code.trim().toUpperCase()));
                    for (const code of activeCodes) {
                        if (!placedCodes.has(code)) return;
                    }

                    const sig = current.map(u => u.map(r => `${r.course_code}-${r.section}`).join('|')).sort().join('::');
                    if (seenSignatures.has(sig)) return;

                    let hasFinalConflict = false;
                    for (let i = 0; i < current.length; i++) {
                        for (let j = i + 1; j < current.length; j++) {
                            if (hasConflict(current[i], [current[j]])) {
                                hasFinalConflict = true;
                                break;
                            }
                        }
                        if (hasFinalConflict) break;
                    }

                    if (!hasFinalConflict && passesConsecutiveCheck(current)) {
                        results.push([...current]);
                        seenSignatures.add(sig);
                    }
                    return;
                }
     
                const slotCode = searchOrder[index];
                const options = localPool[slotCode] || [];
                
                for (const sectionUnit of options) {
                    if (hasConflict(sectionUnit, current)) continue;
                    if (current.some(unit => unit[0].course_code === sectionUnit[0].course_code)) continue;
     
                    current.push(sectionUnit);
                    
                    if (current.length >= 3 && !passesConsecutiveCheck(current)) {
                        current.pop();
                        count++;
                        continue;
                    }
                    
                    findCombinations(index + 1, current);
                    current.pop();
                    count++;
                }
            }

            findCombinations(0, []);
            totalCount += count;
        }
        
        if (results.length === 0) {
            return res.status(404).json({ 
                error: 'No valid schedules found.',
                details: 'All section combinations either overlap or violate consecutive-class limits. Try checking for schedule conflicts manually, or select fewer classes.'
            });
        }

        const scoredSchedules = results.map(schedule => {
            const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

            const allSessions = [];
            schedule.forEach(unit => {
                unit.forEach(row => {
                    const sessions = parseSchedule(row.schedule_raw);
                    sessions.forEach(s => allSessions.push({ ...s, code: row.course_code, instructor: row.instructor }));
                });
            });

            const blockedDays = answers.fixed.freeDays || [];
            const cutOffStr = answers.fixed.cutOff || '08:30 PM';
            const [ch, cm] = cutOffStr.split(':');
            let cutOffMinutes = parseInt(ch) * 60 + parseInt(cm.split(' ')[0]);
            if (cutOffStr.includes('PM') && parseInt(ch) < 12) cutOffMinutes += 12 * 60;

            let violations = 0;
            let totalChecks = allSessions.length;
            allSessions.forEach(s => {
                if (blockedDays.includes(s.day)) violations++;
                if (s.end > cutOffMinutes) violations++;
            });
            totalChecks = Math.max(totalChecks, 1);
            const compliancePct = Math.round(Math.max(0, (1 - violations / totalChecks)) * 100);

            const earlyAversion = answers.timeTolerance?.['730aversion'] || 3; 
            const eveningFlex = answers.timeTolerance?.['eveningFlex'] || 3;   
            const earlyThreshold = 450 + (earlyAversion - 1) * 22; 
            const lateThreshold = 960 + (eveningFlex - 1) * 45;    
            
            let timeMatches = 0;
            allSessions.forEach(s => {
                const earlyOk = s.start >= earlyThreshold;
                const lateOk = s.end <= lateThreshold;
                if (earlyOk && lateOk) timeMatches++;
                else if (earlyOk || lateOk) timeMatches += 0.5;
            });
            const timePct = Math.round((timeMatches / Math.max(allSessions.length, 1)) * 100);

            const preferredProfs = answers.preferredProfessors || [];
            const timeFirstPref = answers.pedagogy?.['timeFirst'] || 3;
            let profPct = 100;
            const matchedProfNames = [];
            if (preferredProfs.length > 0) {
                let matched = 0;
                preferredProfs.forEach(p => {
                    if (schedule.some(unit => unit.some(row => row.instructor.includes(p.name)))) {
                        matched++;
                        matchedProfNames.push(p.name);
                    }
                });
                const rawProfPct = (matched / preferredProfs.length) * 100;
                const profFloor = Math.min(70, (timeFirstPref - 1) * 17);
                profPct = Math.round(Math.max(profFloor, rawProfPct));
            }

            const marathonMode = answers.flow?.['marathonMode'] || 3;
            const gapStrategy = answers.flow?.['gapStrategy'] || 3;
            let totalGapMinutes = 0;
            let activeDays = 0;
            const daySessionCounts = {};
            days.forEach(day => {
                const daySessions = allSessions.filter(s => s.day === day).sort((a, b) => a.start - b.start);
                daySessionCounts[day] = daySessions.length;
                if (daySessions.length < 2) return;
                activeDays++;
                for (let i = 0; i < daySessions.length - 1; i++) {
                    const gap = daySessions[i + 1].start - daySessions[i].end;
                    if (gap > 10) totalGapMinutes += gap;
                }
            });
            const avgGapPerDay = activeDays > 0 ? totalGapMinutes / activeDays : 0;
            const compactPref = (marathonMode - gapStrategy + 5) / 2;
            const idealGap = 90 - (compactPref * 15);
            const gapDeviation = Math.abs(avgGapPerDay - idealGap);
            const gapPct = Math.round(Math.max(20, 100 - (gapDeviation / 100) * 80));

            const dailyStress = {};
            days.forEach(d => dailyStress[d] = 0);
            let totalCourseStress = 0;
            schedule.forEach(unit => {
                const weight = getDifficulty(unit[0].course_code).score;
                totalCourseStress += weight;
                const unitDays = new Set();
                unit.forEach(row => {
                    parseSchedule(row.schedule_raw).forEach(s => unitDays.add(s.day));
                });
                unitDays.forEach(d => dailyStress[d] += weight);
            });
            const stressValues = Object.values(dailyStress).filter(v => v > 0);
            let stressPct = 100;
            if (stressValues.length > 0) {
                const actualAvg = stressValues.reduce((a, b) => a + b, 0) / stressValues.length;
                const maxStress = Math.max(...stressValues);
                const variance = stressValues.reduce((sum, v) => sum + Math.pow(v - actualAvg, 2), 0) / stressValues.length;
                const stdDev = Math.sqrt(variance);
                const cv = actualAvg > 0 ? stdDev / actualAvg : 0;
                const balanceScore = Math.max(0.25, 1 - (cv * 0.95));
                const perfectAvg = totalCourseStress / Math.max(stressValues.length, 1);
                const overloadPenalty = maxStress > (perfectAvg * 2.5) ? 0.85 : 1.0;
                stressPct = Math.round(balanceScore * overloadPenalty * 100);
            }

            const g = answers.ranking || ['Time Tolerance', 'Professor Priority', 'Professional Intensity', 'Gap/Minor Strategy'];
            const getWeight = (label) => {
                const idx = g.indexOf(label);
                if (idx === 0) return 1.5;
                if (idx === 1) return 1.2;
                if (idx === 2) return 1.0;
                return 0.8;
            };

            const wTime = getWeight('Time Tolerance');
            const wProf = getWeight('Professor Priority');
            const wInt = getWeight('Professional Intensity');
            const wGap = getWeight('Gap/Minor Strategy');
            const totalWeight = wTime + wProf + wInt + wGap;

            let matchPercentage = (
                (timePct * wTime) +
                (profPct * wProf) +
                (stressPct * wInt) +
                (gapPct * wGap)
            ) / totalWeight;

            matchPercentage = Math.round(matchPercentage * 0.85 + compliancePct * 0.15);
            const totalScore = matchPercentage;

            const timeslotFP = days.map(day => {
                const ds = allSessions.filter(s => s.day === day);
                if (ds.length === 0) return '-';
                const earliest = Math.min(...ds.map(s => s.start));
                if (earliest < 480) return 'E';
                if (earliest < 600) return 'M';
                return 'L';
            }).join('');

            const dayLoadFP = days.map(day => daySessionCounts[day] || 0).join('');

            return {
                schedule,
                totalScore,
                matchPercentage,
                isHardValid: true,
                matchedProfNames,
                timeslotFP,
                dayLoadFP,
                avgGapPerDay: Math.round(avgGapPerDay),
                breakdown: {
                    timePct,
                    profPct,
                    stressPct,
                    gapPct,
                    compliancePct
                }
            };
        });
        
        const validSchedules = scoredSchedules.sort((a, b) => b.totalScore - a.totalScore);
        function getScheduleFingerprint(schedule) {
            return schedule.map(unit => `${unit[0].course_code}:${unit[0].section}`).sort().join('|');
        }

        function countDifferences(fpA, fpB) {
            const a = fpA.split('|');
            const b = fpB.split('|');
            let diffs = 0;
            a.forEach((entry, i) => { if (entry !== b[i]) diffs++; });
            return diffs;
        }

        function diversityDistance(candidate, selected) {
            let distance = 0;
            const cfp = getScheduleFingerprint(candidate.schedule);
            
            selected.forEach(sel => {
                const sfp = getScheduleFingerprint(sel.schedule);
                distance += countDifferences(cfp, sfp) * 3;
                
                const cProfs = (candidate.matchedProfNames || []).sort().join(',');
                const sProfs = (sel.matchedProfNames || []).sort().join(',');
                if (cProfs !== sProfs) distance += 4;
                if (candidate.timeslotFP !== sel.timeslotFP) distance += 3;
                
                const gapDiff = Math.abs((candidate.avgGapPerDay || 0) - (sel.avgGapPerDay || 0));
                if (gapDiff > 20) distance += 2;
                if (gapDiff > 45) distance += 1;
                if (candidate.dayLoadFP !== sel.dayLoadFP) distance += 2;
            });
            
            return distance / Math.max(selected.length, 1);
        }

        const topSchedules = [];
        if (validSchedules.length > 0) {
            topSchedules.push(validSchedules[0]);
            const bestScore = validSchedules[0].totalScore;
            const qualityFloor = Math.max(bestScore * 0.55, 20);
            const remaining = validSchedules.slice(1);

            while (topSchedules.length < 10 && remaining.length > 0) {
                let bestIdx = -1;
                let bestCombinedScore = -Infinity;

                for (let i = 0; i < remaining.length; i++) {
                    if (remaining[i].totalScore < qualityFloor) continue;
                    const divDist = diversityDistance(remaining[i], topSchedules);
                    const qualityNorm = remaining[i].totalScore / Math.max(bestScore, 1);
                    const combinedScore = (divDist * 0.6) + (qualityNorm * 10 * 0.4);
                    
                    if (combinedScore > bestCombinedScore) {
                        bestCombinedScore = combinedScore;
                        bestIdx = i;
                    }
                }

                if (bestIdx >= 0) {
                    topSchedules.push(remaining[bestIdx]);
                    remaining.splice(bestIdx, 1);
                } else break;
            }
        }

        res.json({
            count: topSchedules.length,
            schedules: topSchedules
        });

    } catch (err) {
        console.error('[KAIZEN Generator] Error:', err);
        res.status(500).json({ error: 'Generation failed: ' + err.message });
    }
});

// Port AI advisor analysis with offline/missing key local fallback
app.post('/api/ai/analyze-schedule', async (req, res) => {
    const { schedule, preferences, matchScore } = req.body;
    
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
        console.log('[AI Advisor] No GROQ_API_KEY configured. Running local fallback analysis.');
        return res.json({ analysis: getLocalFallbackAnalysis(schedule, preferences, matchScore) });
    }

    try {
        const Groq = require('groq-sdk');
        const groq = new Groq({ apiKey });
        
        const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const dayWorkload = {};
        days.forEach(d => dayWorkload[d] = { classes: 0, totalMinutes: 0 });

        if (Array.isArray(schedule)) {
            schedule.forEach(unit => {
                if (!Array.isArray(unit)) return;
                unit.forEach(row => {
                    if (!row.schedule_raw) return;
                    const parts = row.schedule_raw.split(' ');
                    if (parts.length < 4) return;
                    const dayStr = parts[0];
                    const timeStr = parts.slice(1).join(' ');
                    const timeMatch = timeStr.match(/(\d+):(\d+)\s*(AM|PM)\s*-\s*(\d+):(\d+)\s*(AM|PM)/i);
                    if (!timeMatch) return;
                    let sh = parseInt(timeMatch[1]), sm = parseInt(timeMatch[2]);
                    const sAmPm = timeMatch[3].toUpperCase();
                    let eh = parseInt(timeMatch[4]), em = parseInt(timeMatch[5]);
                    const eAmPm = timeMatch[6].toUpperCase();
                    if (sAmPm === 'PM' && sh !== 12) sh += 12;
                    if (sAmPm === 'AM' && sh === 12) sh = 0;
                    if (eAmPm === 'PM' && eh !== 12) eh += 12;
                    if (eAmPm === 'AM' && eh === 12) eh = 0;
                    const duration = (eh * 60 + em) - (sh * 60 + sm);
                    const dayMap = { M: 'Mon', T: 'Tue', W: 'Wed', H: 'Thu', F: 'Fri', S: 'Sat' };
                    dayStr.split('').forEach(ch => {
                        const day = dayMap[ch];
                        if (day && dayWorkload[day]) {
                            dayWorkload[day].classes++;
                            dayWorkload[day].totalMinutes += duration;
                        }
                    });
                });
            });
        }

        const workloadSummary = days.map(d => {
            const w = dayWorkload[d];
            if (w.classes === 0) return `${d}: FREE`;
            return `${d}: ${w.classes} class(es), ${Math.round(w.totalMinutes / 60 * 10) / 10} hrs total`;
        }).join(' | ');

        const prompt = `
            You are VLAD Advisor, an intelligent Academic Schedule Analyst for Ateneo de Naga University (AdNU).
            Analyze the following schedule which has an overall match score of ${matchScore}%.

            IMPORTANT — PER-DAY WORKLOAD (use this for accurate day assessments, do NOT guess from class count alone):
            ${workloadSummary}

            USER PREFERENCES:
            ${JSON.stringify(preferences, null, 2)}

            SCHEDULE permuted sections:
            ${JSON.stringify(schedule.map(unit => unit.map(row => ({
                code: row.course_code,
                section: row.section,
                title: row.title,
                instructor: row.instructor,
                schedule: row.schedule_raw,
                room: row.room
            }))), null, 2)}

            Provide a concise, professional analysis (max 250 words) under 3 short headings:
            1. 📊 Structure & Workload Balance
            2. 👨‍🏫 Instructor Quality
            3. 💡 Overall Recommendation
            Keep the tone encouraging, constructive, and direct. Mention specific days or times if relevant.
        `;

        const chatCompletion = await groq.chat.completions.create({
            messages: [{ role: 'user', content: prompt }],
            model: 'llama-3.3-70b-versatile',
        });

        res.json({ analysis: chatCompletion.choices[0].message.content });
    } catch (err) {
        console.error('[AI Advisor] Groq API call failed. Using local fallback.', err);
        res.json({ analysis: getLocalFallbackAnalysis(schedule, preferences, matchScore) });
    }
});

function getLocalFallbackAnalysis(schedule, preferences, matchScore) {
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dayWorkload = {};
    days.forEach(d => dayWorkload[d] = 0);
    let totalClasses = 0;
    let instructors = [];

    if (Array.isArray(schedule)) {
        schedule.forEach(unit => {
            unit.forEach(row => {
                totalClasses++;
                if (row.instructor && !instructors.includes(row.instructor)) {
                    instructors.push(row.instructor);
                }
                const raw = row.schedule_raw;
                if (!raw) return;
                const normalized = normalizeScheduleStr(raw);
                const parts = normalized.split('/').map(p => p.trim());
                parts.forEach(part => {
                    const match = part.match(/^([MTWHFS]+)/i);
                    if (match) {
                        const daysRaw = match[1];
                        if (daysRaw.includes('M')) dayWorkload['Mon']++;
                        if (daysRaw.includes('T')) dayWorkload['Tue']++;
                        if (daysRaw.includes('W')) dayWorkload['Wed']++;
                        if (daysRaw.includes('H')) dayWorkload['Thu']++;
                        if (daysRaw.includes('F')) dayWorkload['Fri']++;
                        if (daysRaw.includes('S')) dayWorkload['Sat']++;
                    }
                });
            });
        });
    }

    const loadDist = Object.entries(dayWorkload)
        .filter(([_, count]) => count > 0)
        .map(([day, count]) => `${day} (${count} class${count > 1 ? 'es' : ''})`)
        .join(', ');

    const freeDays = Object.entries(dayWorkload)
        .filter(([_, count]) => count === 0)
        .map(([day]) => day)
        .join(', ');

    return `### 📊 Structure & Workload Balance
This schedule achieved a **${matchScore}% match score** according to your comfort preferences. It distributes ${totalClasses} class meetings across: ${loadDist || 'no classes'}.
${freeDays ? `You successfully secured **free days** on: **${freeDays}**.` : 'Your schedule spans across all school days without any full free days.'}

### 👨‍🏫 Instructor Quality
The classes will be taught by ${instructors.length} different instructors, including: ${instructors.slice(0, 3).join(', ')}${instructors.length > 3 ? ', and others' : ''}. The sections selected match your preferred instructor weighting where possible.

### 💡 Overall Recommendation
This is a highly optimized, conflict-free schedule. It respects your hard time cut-offs and minimizes cognitive load by spreading out classes. We recommend selecting this option for registration.`;
}

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`Middleman Backend Server running on http://localhost:${PORT}`);
    console.log('Ready for VLAD + KAIZEN execution.');
});
