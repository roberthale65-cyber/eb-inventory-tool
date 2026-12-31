const express = require('express');
const cors    = require('cors');
const crypto  = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
// Every outside call gets a time limit (node-fetch has none): an Airtable, Shopify, Drive or Claude
// connection that opened and then stalled used to hang forever, and with it everything waiting on
// a shared load (the inventory cache, the branding queue). The limit covers reading the reply too;
// video transfers pass a longer { timeout }.
const FETCH_TIMEOUT_MS = 2 * 60 * 1000;
const FETCH_TIMEOUT_CLAUDE_MS = 5 * 60 * 1000; // long listings and video moments take a while
const fetch = (url, { timeout, ...opts } = {}) => {
  const ms = timeout || (String(url).startsWith('https://api.anthropic.com/') ? FETCH_TIMEOUT_CLAUDE_MS : FETCH_TIMEOUT_MS);
  return import('node-fetch').then(({default: f}) => f(url, { ...opts, signal: opts.signal || AbortSignal.timeout(ms) }));
};
const FETCH_VIDEO_TIMEOUT_MS = 20 * 60 * 1000;
const FormData = require('form-data'); // streaming multipart for staged video uploads
const { CLAUDE_URL, CLAUDE_MODEL, CLAUDE_FAST_MODEL, claudeHeaders, claudeBody, claudeReplyText } = require('./lib/claude');
const { mediaAlt, needsAlt } = require('./lib/alt-text');
const { packedWeightLb } = require('./lib/packed-weight');
 
const app = express();
app.use(cors({
  origin: [
    'https://roberthale65-cyber.github.io',
    'https://eternalbloomsbypatti.com',
    'https://eternalbloomsdesigns.com',
    'null'
  ],
  maxAge: 2 * 60 * 60 // the passcode header makes every call preflight; let browsers remember it
}));
// Passcode: the server URL is public (it's in master.html), so with APP_KEY set every route
// except the ones below needs EB Master's passcode in the x-app-key header. Checked before the
// body is read, so a stranger can't make the server parse a 150 MB upload either. Without
// APP_KEY the server stays open, as before.
const APP_KEY = process.env.APP_KEY || '';
const APP_OPEN = [
  /^\/(health|health\/deadlines|version|airtable-usage)$/,     // read-only status
  /^\/(auth|drive-auth|pinterest-auth|meta-auth)(\/callback)?$/, // OAuth: opened as pages, checked by each provider
  /^\/webhooks\//,                                            // Shopify, checked by HMAC
  /^\/marketing\/media\//,                                     // fetched by Pinterest, Instagram and Facebook
  /^\/marketing\/(cut-jobs|cut-upload\/|cut-failed\/)/,       // the video maker, checked by SOCIAL_CUT_KEY
  /^\/outreach\/unsubscribe$/                                 // the unsubscribe link in outreach emails, checked by its signature
];
const sameSecret = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
app.use((req, res, next) => {
  if (!APP_KEY || req.method === 'OPTIONS' || APP_OPEN.some(re => re.test(req.path))) return next();
  if (sameSecret(req.get('x-app-key') || '', APP_KEY)) return next();
  res.status(401).json({ error: 'EB Master passcode needed', appKey: true });
});
// Capture the raw request body ONLY for Shopify webhook routes, so we can verify
// the HMAC signature (JSON parsing otherwise discards the exact bytes Shopify signed).
// Scoped by path to avoid holding large image-upload buffers in memory.
// Routes open without the passcode (webhooks, OAuth, unsubscribe…) only ever get small bodies, so
// they're capped at 2 MB: a stranger could otherwise make the server read 150 MB per request.
const jsonVerify = (req, res, buf) => { if (req.url && req.url.startsWith('/webhooks/')) req.rawBody = buf; };
const jsonBig = express.json({ limit: '150mb', verify: jsonVerify }), jsonSmall = express.json({ limit: '2mb', verify: jsonVerify });
app.use((req, res, next) => (APP_OPEN.some(re => re.test(req.path)) ? jsonSmall : jsonBig)(req, res, next));
// Tag every request so each Airtable call made while serving it is counted against its
// route (see airtableReq / GET /airtable-usage). Record ids are folded to :id.
const atCallCtx = new AsyncLocalStorage();
app.use((req, res, next) => atCallCtx.run({ source: req.method + ' ' + req.path.replace(/rec[A-Za-z0-9]{14}/g, ':id') }, next));
 
const SHOPIFY_API_KEY    = process.env.SHOPIFY_API_KEY;
const SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET;
const SHOPIFY_STORE      = process.env.SHOPIFY_STORE;
// Every Shopify Admin API call uses this version. Shopify supports each one for about 12 months;
// GET /health/deadlines and the weekly Deadline watch issue warn before it runs out.
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-04';
const SERVER_URL         = process.env.SERVER_URL;
const ANTHROPIC_API_KEY  = process.env.ANTHROPIC_API_KEY;
const GOOGLE_CLIENT_ID   = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const AIRTABLE_TOKEN     = process.env.AIRTABLE_TOKEN;
const PORT               = process.env.PORT || 3000;

// ── Airtable config ───────────────────────────────────────────
const AT_BASE_ID       = 'appHw4SEE5RNT8tCV';
const AT_INVENTORY_TBL = 'tbl29ndzXDXXU8f7x';
const AT_COSTS_TBL     = 'Costs';
const AT_SHIP_PROFILE_MAP_TBL = 'tblvrYkGkIFP9rEPg'; // "Shipping Profile Map": Tier (T1–T4) → Delivery Profile GID

// ── Shopify standard product category (taxonomy) GIDs ─────────
// Map the "Product Category" label (from Airtable / Step 1.1) to a Shopify
// taxonomy node. REST can't set the category, so /create-product sets it via
// a follow-up productUpdate GraphQL mutation. Add-on has no entry on purpose —
// the category is chosen manually on Shopify for those.
const SHOPIFY_CATEGORY_GIDS = {
  'Wreaths':                     'gid://shopify/TaxonomyCategory/hg-3-76-2',
  'Artificial Flowering Plants': 'gid://shopify/TaxonomyCategory/hg-3-2-1'
};

// ── EB color → Shopify "Color" metaobject (shopify.color-pattern) ─────
// Each EB Color(s) value maps to a color-pattern metaobject. The metaobject
// carries the exact EB shade as its label PLUS a color_taxonomy_reference to
// the nearest Shopify standard color, so the native Color filter and
// marketplaces group it correctly while the exact shade still shows. Created
// 2026-06-29 (metaobjectCreate). The Airtable "Value Crosswalk" table is the
// authoritative nearest-color mapping; update both together.
const SHOPIFY_COLOR_METAOBJECTS = {
  'White':         'gid://shopify/Metaobject/214182789255',
  'Silver':        'gid://shopify/Metaobject/246366175367',
  'Bronze':        'gid://shopify/Metaobject/246337962119',
  'Brown':         'gid://shopify/Metaobject/247313924231',
  'Red':           'gid://shopify/Metaobject/214182756487',
  'Orange':        'gid://shopify/Metaobject/245698297991',
  'Yellow':        'gid://shopify/Metaobject/214355935367',
  'Green':         'gid://shopify/Metaobject/214372548743',
  'Blue':          'gid://shopify/Metaobject/214182690951',
  'Purple':        'gid://shopify/Metaobject/214355837063',
  'Pink':          'gid://shopify/Metaobject/214372581511',
  'Gray':          'gid://shopify/Metaobject/248710070407',
  'Black':         'gid://shopify/Metaobject/248710103175',
  'Gold':          'gid://shopify/Metaobject/248710135943',
  'Cream':         'gid://shopify/Metaobject/248710168711',
  'Burgundy':      'gid://shopify/Metaobject/248710201479',
  'Light Blue':    'gid://shopify/Metaobject/248710234247',
  'Lavender':      'gid://shopify/Metaobject/248710267015',
  'Copper':        'gid://shopify/Metaobject/248710299783',
  'Rust':          'gid://shopify/Metaobject/248710332551',
  'Yellow-Orange': 'gid://shopify/Metaobject/248710365319',
  'Teal':          'gid://shopify/Metaobject/248710398087',
  'Peach':         'gid://shopify/Metaobject/248710430855',
  'Beige':         'gid://shopify/Metaobject/248784158855',
  'Navy':          'gid://shopify/Metaobject/248784191623',
  'Clear':         'gid://shopify/Metaobject/248784224391',
  'Multicolor':    'gid://shopify/Metaobject/248784257159',
  'Rose gold':     'gid://shopify/Metaobject/248784289927',
  'Rainbow':       'gid://shopify/Metaobject/248784322695'
};

// Plant name / Suitable location / Pattern → existing metaobject GIDs. Hardcoded
// (NOT runtime query/create) because the 2026-04 Admin API rejects metaobjectCreate
// for these reserved 'shopify--…' definitions and the metaobjects query returns
// empty server-side. Same proven approach as SHOPIFY_COLOR_METAOBJECTS. Values not
// listed here are skipped on publish — add the metaobject in Shopify admin, then
// add its GID here. (Pattern entries live in the color-pattern definition.)
const SHOPIFY_PLANT_METAOBJECTS = {
  'Anemone':'gid://shopify/Metaobject/255705055367','Fern':'gid://shopify/Metaobject/214355804295','Daisy':'gid://shopify/Metaobject/214355902599','Ivy':'gid://shopify/Metaobject/214355968135','Other':'gid://shopify/Metaobject/214356033671','Geranium':'gid://shopify/Metaobject/214392635527','Hydrangea':'gid://shopify/Metaobject/245697446023','Magnolia':'gid://shopify/Metaobject/246351790215','Tulip':'gid://shopify/Metaobject/246352117895','Sunflower':'gid://shopify/Metaobject/246375514247','Spider Mums':'gid://shopify/Metaobject/246375809159','Wisteria':'gid://shopify/Metaobject/246380658823','Decorative Berries Artificial':'gid://shopify/Metaobject/246394093703','Freesia':'gid://shopify/Metaobject/246395240583','Ranunculus':'gid://shopify/Metaobject/246395469959','Rose':'gid://shopify/Metaobject/246395535495','Poppies':'gid://shopify/Metaobject/246539681927','Wax Flowers':'gid://shopify/Metaobject/247317725319','Dahlia':'gid://shopify/Metaobject/247325393031','Pine':'gid://shopify/Metaobject/247325425799','Pansy':'gid://shopify/Metaobject/247338532999','Plum Blossom':'gid://shopify/Metaobject/247340073095','Cherry Blossoms':'gid://shopify/Metaobject/247350919303','Flower Buds':'gid://shopify/Metaobject/247351181447','Ranunculus Roses':'gid://shopify/Metaobject/247775035527','Grape vine':'gid://shopify/Metaobject/247775068295','Wildflower':'gid://shopify/Metaobject/248712396935','Peony':'gid://shopify/Metaobject/248761319559','Aeonium':'gid://shopify/Metaobject/248788811911','Allium':'gid://shopify/Metaobject/248788844679','Alocasia':'gid://shopify/Metaobject/248788877447','Aloe vera':'gid://shopify/Metaobject/248788910215','Amaryllis':'gid://shopify/Metaobject/248788942983','Anthurium':'gid://shopify/Metaobject/248788975751','Aralia':'gid://shopify/Metaobject/248789008519','Aubergine':'gid://shopify/Metaobject/248789041287','Bamboo':'gid://shopify/Metaobject/248789074055','Basil':'gid://shopify/Metaobject/248789106823','Bay leaves':'gid://shopify/Metaobject/248789139591','Begonia':'gid://shopify/Metaobject/248789172359','Bell pepper':'gid://shopify/Metaobject/248789205127','Bird of paradise':'gid://shopify/Metaobject/248789237895','Bonsai':'gid://shopify/Metaobject/248789270663','Bougainvillea':'gid://shopify/Metaobject/248789303431','Boxwood':'gid://shopify/Metaobject/248789336199','Cactus':'gid://shopify/Metaobject/248789368967','Calathea':'gid://shopify/Metaobject/248789401735','Cherry':'gid://shopify/Metaobject/248789434503','Cherry tomato':'gid://shopify/Metaobject/248789467271','Chervil':'gid://shopify/Metaobject/248789500039','Chives':'gid://shopify/Metaobject/248789532807','Chrysanthemum':'gid://shopify/Metaobject/248789565575','Cilantro':'gid://shopify/Metaobject/248789598343','Coriander':'gid://shopify/Metaobject/248789631111','Cotton':'gid://shopify/Metaobject/248789663879','Courgette':'gid://shopify/Metaobject/248789696647','Crocus':'gid://shopify/Metaobject/248789729415','Cucumber':'gid://shopify/Metaobject/248789762183','Curry leaves':'gid://shopify/Metaobject/248789794951','Cyclamen':'gid://shopify/Metaobject/248789827719','Daffodil':'gid://shopify/Metaobject/248789860487','Dandelion':'gid://shopify/Metaobject/248789893255','Dill':'gid://shopify/Metaobject/248789926023','Echeveria':'gid://shopify/Metaobject/248789958791','Echinacea':'gid://shopify/Metaobject/248789991559','Edelweiss':'gid://shopify/Metaobject/248790024327','Eucalyptus':'gid://shopify/Metaobject/248790057095','Fennel':'gid://shopify/Metaobject/248790089863','Ficus':'gid://shopify/Metaobject/248790122631','Fir':'gid://shopify/Metaobject/248790155399','Forsythia':'gid://shopify/Metaobject/248790188167','Galanthus':'gid://shopify/Metaobject/248790220935','Gardenia':'gid://shopify/Metaobject/248790319239','Grass':'gid://shopify/Metaobject/248790352007','Hibiscus':'gid://shopify/Metaobject/248790384775','Honeysuckle':'gid://shopify/Metaobject/248790417543','Hosta':'gid://shopify/Metaobject/248790450311','Hyacinth':'gid://shopify/Metaobject/248790483079','Jasmine':'gid://shopify/Metaobject/248790515847','Lavender':'gid://shopify/Metaobject/248790548615','Lily':'gid://shopify/Metaobject/248790581383','Marigold':'gid://shopify/Metaobject/248790614151','Marjoram':'gid://shopify/Metaobject/248790646919','Mint':'gid://shopify/Metaobject/248790679687','Miscanthus sinensis':'gid://shopify/Metaobject/248790712455','Monstera':'gid://shopify/Metaobject/248790745223','Olive':'gid://shopify/Metaobject/248790777991','Orchid':'gid://shopify/Metaobject/248790810759','Oregano':'gid://shopify/Metaobject/248790843527','Palm':'gid://shopify/Metaobject/248790876295','Pampas grass':'gid://shopify/Metaobject/248790909063','Papyrus':'gid://shopify/Metaobject/248790941831','Parsley':'gid://shopify/Metaobject/248790974599','Petunia':'gid://shopify/Metaobject/248791007367','Phalaenopsis':'gid://shopify/Metaobject/248791105671','Philodendron':'gid://shopify/Metaobject/248791138439','Poinsettia':'gid://shopify/Metaobject/248791171207','Protea':'gid://shopify/Metaobject/248791203975','Rosemary':'gid://shopify/Metaobject/248791236743','Rubber plant':'gid://shopify/Metaobject/248791269511','Sage':'gid://shopify/Metaobject/248791302279','Sansevieria':'gid://shopify/Metaobject/248791335047','Spider plant':'gid://shopify/Metaobject/248791367815','Sweet pea':'gid://shopify/Metaobject/248791400583','Tarragon':'gid://shopify/Metaobject/248791433351','Thyme':'gid://shopify/Metaobject/248791466119','Tomato':'gid://shopify/Metaobject/248791498887','Venus flytrap':'gid://shopify/Metaobject/248791531655','Violet':'gid://shopify/Metaobject/248791564423','Water lily':'gid://shopify/Metaobject/248791597191','Weeping fig':'gid://shopify/Metaobject/248791629959','Willow':'gid://shopify/Metaobject/248791662727','Yarrow':'gid://shopify/Metaobject/248791695495','Yucca':'gid://shopify/Metaobject/248791728263','Zamioculcas':'gid://shopify/Metaobject/248791761031','Zinnia':'gid://shopify/Metaobject/248791793799'
};
const SHOPIFY_LOCATION_METAOBJECTS = {
  'Living room':'gid://shopify/Metaobject/214355869831','Kitchen':'gid://shopify/Metaobject/214356000903','Hallway':'gid://shopify/Metaobject/214356066439','Entrance':'gid://shopify/Metaobject/214356099207','Dining room':'gid://shopify/Metaobject/214356131975','Corridor':'gid://shopify/Metaobject/214356164743','Bedroom':'gid://shopify/Metaobject/214356197511','Bathroom':'gid://shopify/Metaobject/214356230279',"Children's room":'gid://shopify/Metaobject/246375055495','Porch':'gid://shopify/Metaobject/246380986503','Laundry room':'gid://shopify/Metaobject/246386458759','Balcony':'gid://shopify/Metaobject/248791826567','Courtyard':'gid://shopify/Metaobject/248791859335','Garage':'gid://shopify/Metaobject/248791892103','Garden':'gid://shopify/Metaobject/248791924871','Other':'gid://shopify/Metaobject/248791957639','Patio':'gid://shopify/Metaobject/248791990407','Storage room':'gid://shopify/Metaobject/248792023175'
};
const SHOPIFY_PATTERN_METAOBJECTS = {
  'Floral':'gid://shopify/Metaobject/246380920967','Plaid':'gid://shopify/Metaobject/246382624903','Striped':'gid://shopify/Metaobject/246394126471','Abstract':'gid://shopify/Metaobject/248784420999','Animal':'gid://shopify/Metaobject/248784453767','Art':'gid://shopify/Metaobject/248784486535','Bead & reel':'gid://shopify/Metaobject/248784519303','Birds':'gid://shopify/Metaobject/248784552071','Brick':'gid://shopify/Metaobject/248784584839',"Bull's eye":'gid://shopify/Metaobject/248784617607','Camouflage':'gid://shopify/Metaobject/248784650375','Characters':'gid://shopify/Metaobject/248784683143','Checkered':'gid://shopify/Metaobject/248784715911','Chevron':'gid://shopify/Metaobject/248784748679','Chinoiserie':'gid://shopify/Metaobject/248784781447','Christmas':'gid://shopify/Metaobject/248784814215','Collage':'gid://shopify/Metaobject/248784846983','Coral':'gid://shopify/Metaobject/248784879751','Damask':'gid://shopify/Metaobject/248784912519','Diagonal':'gid://shopify/Metaobject/248784945287','Diamond':'gid://shopify/Metaobject/248784978055',"Dog's tooth":'gid://shopify/Metaobject/248785010823','Dots':'gid://shopify/Metaobject/248785043591','Egg & dart':'gid://shopify/Metaobject/248785076359','Ethnic':'gid://shopify/Metaobject/248785109127','Everlasting knot':'gid://shopify/Metaobject/248785141895','Fret':'gid://shopify/Metaobject/248785174663','Geometric':'gid://shopify/Metaobject/248785207431','Guilloche':'gid://shopify/Metaobject/248785240199','Hearts':'gid://shopify/Metaobject/248785272967','Illusion':'gid://shopify/Metaobject/248785305735','Lace':'gid://shopify/Metaobject/248785338503','Leaves':'gid://shopify/Metaobject/248785371271','Logo':'gid://shopify/Metaobject/248785404039','Mosaic':'gid://shopify/Metaobject/248785436807','Ogee':'gid://shopify/Metaobject/248785469575','Organic':'gid://shopify/Metaobject/248785502343','Other':'gid://shopify/Metaobject/248785535111','Paisley':'gid://shopify/Metaobject/248785567879','Rainbow':'gid://shopify/Metaobject/248785600647','Random':'gid://shopify/Metaobject/248785633415','Scale':'gid://shopify/Metaobject/248785666183','Scroll':'gid://shopify/Metaobject/248785698951','Solid':'gid://shopify/Metaobject/248785731719','Stars':'gid://shopify/Metaobject/248785764487','Swirl':'gid://shopify/Metaobject/248785797255','Text':'gid://shopify/Metaobject/248785830023','Texture':'gid://shopify/Metaobject/248785862791','Tie-dye':'gid://shopify/Metaobject/248785895559','Trellis':'gid://shopify/Metaobject/248785928327','Vehicle':'gid://shopify/Metaobject/248785961095'
};
// Additional shopify-namespace taxonomy attributes (same hardcoded-GID approach —
// the Admin API can't query/create these reserved metaobjects, but the values
// below already exist in the store). Harvested via the Shopify MCP 2026-06-30.
// Unlisted values are skipped on publish; add the metaobject in Shopify, then its GID here.
// 'Wall-Door Pocket' metaobject (246336356487) was relabeled to 'Wall/door pocket' in Shopify.
// Retired as Arrangement options (2026-07-01): Centerpiece, Home Decor, Wall Pocket, Planter,
// Pot, and (second pass) Door Decor + Metal Planter — their metaobjects were deleted.
const SHOPIFY_ARRANGEMENT_METAOBJECTS = {
  'Other':'gid://shopify/Metaobject/214355771527','Wall/door pocket':'gid://shopify/Metaobject/246336356487','Vase':'gid://shopify/Metaobject/246395306119','Basket':'gid://shopify/Metaobject/248792055943','Bouquet':'gid://shopify/Metaobject/248792088711','Box':'gid://shopify/Metaobject/248792121479'
};
const SHOPIFY_CONTAINER_METAOBJECTS = {
  'Planter':'gid://shopify/Metaobject/245698363527','Pot':'gid://shopify/Metaobject/246395437191','Vase':'gid://shopify/Metaobject/246395502727','Barrel':'gid://shopify/Metaobject/248792154247','Basket':'gid://shopify/Metaobject/248792187015','Box':'gid://shopify/Metaobject/248792219783','None':'gid://shopify/Metaobject/248792252551','Other':'gid://shopify/Metaobject/248792285319','Urn':'gid://shopify/Metaobject/248792318087'
};
const SHOPIFY_STEM_METAOBJECTS = {
  'Medium':'gid://shopify/Metaobject/246395404423','Long':'gid://shopify/Metaobject/246539714695','Short':'gid://shopify/Metaobject/248750866567','Other':'gid://shopify/Metaobject/248792350855'
};
// Full decoration-material coverage. Last 4 are EB-specific custom metaobjects whose
// taxonomy_reference points at the nearest base value (Grapevine/Pine → Wood, Candle/
// Lights → Other) but keep their own label so they publish AS themselves, not collapsed
// onto the base value's metaobject (created via MCP 2026-06-30).
const SHOPIFY_DECORATION_MATERIAL_METAOBJECTS = {
  'Fabric':'gid://shopify/Metaobject/245698429063','Resin':'gid://shopify/Metaobject/246375317639','Metal':'gid://shopify/Metaobject/246375547015','Silk':'gid://shopify/Metaobject/246375579783','Ceramic':'gid://shopify/Metaobject/246395371655','Wool':'gid://shopify/Metaobject/247312646279','Plastic':'gid://shopify/Metaobject/247339417735','Wood':'gid://shopify/Metaobject/248712364167','Acrylic':'gid://shopify/Metaobject/248786452615','Aluminum':'gid://shopify/Metaobject/248786485383','Bamboo':'gid://shopify/Metaobject/248786518151','Brass':'gid://shopify/Metaobject/248786550919','Bronze':'gid://shopify/Metaobject/248786583687','Canvas':'gid://shopify/Metaobject/248786616455','Capiz':'gid://shopify/Metaobject/248786649223','Cardboard':'gid://shopify/Metaobject/248786681991','Cast iron':'gid://shopify/Metaobject/248786714759','Chrome':'gid://shopify/Metaobject/248786747527','Concrete':'gid://shopify/Metaobject/248786780295','Copper':'gid://shopify/Metaobject/248786813063','Cork':'gid://shopify/Metaobject/248786845831','Cotton':'gid://shopify/Metaobject/248786878599','Crystal':'gid://shopify/Metaobject/248786911367','Faux fur':'gid://shopify/Metaobject/248786944135','Faux leather':'gid://shopify/Metaobject/248786976903','Feathers':'gid://shopify/Metaobject/248787009671','Felt':'gid://shopify/Metaobject/248787042439','Glass':'gid://shopify/Metaobject/248787075207','Hemp':'gid://shopify/Metaobject/248787107975','Iron':'gid://shopify/Metaobject/248787140743','Jute':'gid://shopify/Metaobject/248787173511','Latex':'gid://shopify/Metaobject/248787206279','Leather':'gid://shopify/Metaobject/248787239047','Marble':'gid://shopify/Metaobject/248787271815','Medium density fiberboard (MDF)':'gid://shopify/Metaobject/248787304583','Melamine':'gid://shopify/Metaobject/248787435655','Nylon':'gid://shopify/Metaobject/248787468423','Other':'gid://shopify/Metaobject/248787501191','Paper':'gid://shopify/Metaobject/248787533959','Papier-mâché':'gid://shopify/Metaobject/248787566727','Plush':'gid://shopify/Metaobject/248787599495','Polyester':'gid://shopify/Metaobject/248787632263','Polypropylene (PP)':'gid://shopify/Metaobject/248787665031','Polyvinyl chloride (PVC)':'gid://shopify/Metaobject/248787697799','Porcelain':'gid://shopify/Metaobject/248787730567','Rattan':'gid://shopify/Metaobject/248787763335','Rubber':'gid://shopify/Metaobject/248787796103','Satin':'gid://shopify/Metaobject/248787828871','Sequins':'gid://shopify/Metaobject/248787861639','Silicone':'gid://shopify/Metaobject/248787894407','Stainless steel':'gid://shopify/Metaobject/248787927175','Steel':'gid://shopify/Metaobject/248787959943','Stone':'gid://shopify/Metaobject/248787992711','Suede':'gid://shopify/Metaobject/248788025479','Synthetic':'gid://shopify/Metaobject/248788058247','Terracotta':'gid://shopify/Metaobject/248788091015','Velour':'gid://shopify/Metaobject/248788123783','Velvet':'gid://shopify/Metaobject/248788156551','Veneer':'gid://shopify/Metaobject/248788189319','Vinyl':'gid://shopify/Metaobject/248788222087','Wax':'gid://shopify/Metaobject/248788254855','Zinc':'gid://shopify/Metaobject/248788287623','Grapevine':'gid://shopify/Metaobject/248843829383','Pine':'gid://shopify/Metaobject/248843862151','Candle':'gid://shopify/Metaobject/248843894919','Lights':'gid://shopify/Metaobject/248843927687'
};
// Full planter-material coverage. Galvanized Steel and Basket are EB-specific custom
// metaobjects (taxonomy_reference → Metal / Other) so they keep their own label.
const SHOPIFY_PLANTER_MATERIAL_METAOBJECTS = {
  'Metal':'gid://shopify/Metaobject/245698330759','Ceramic':'gid://shopify/Metaobject/246395338887','Wood':'gid://shopify/Metaobject/247312613511','Resin':'gid://shopify/Metaobject/247317856391','Bamboo':'gid://shopify/Metaobject/248788353159','Concrete':'gid://shopify/Metaobject/248788385927','Glass':'gid://shopify/Metaobject/248788418695','Other':'gid://shopify/Metaobject/248788451463','Plastic':'gid://shopify/Metaobject/248788484231','Stone':'gid://shopify/Metaobject/248788516999','Terracotta':'gid://shopify/Metaobject/248788549767','Galvanized Steel':'gid://shopify/Metaobject/248843960455','Basket':'gid://shopify/Metaobject/248843993223'
};

// Wreath-only taxonomy attributes (created via MCP 2026-06-30).
const SHOPIFY_SHAPE_METAOBJECTS = {
  'Arrow':'gid://shopify/Metaobject/248781078663','Conical':'gid://shopify/Metaobject/248781111431','Custom':'gid://shopify/Metaobject/248781144199','Cylindrical':'gid://shopify/Metaobject/248781176967','Diamond':'gid://shopify/Metaobject/248781209735','Flower':'gid://shopify/Metaobject/248781242503','Free-form':'gid://shopify/Metaobject/248781275271','Heart':'gid://shopify/Metaobject/248781308039','Heptagonal':'gid://shopify/Metaobject/248781340807','Hexagonal':'gid://shopify/Metaobject/248781373575','Kidney-shaped':'gid://shopify/Metaobject/248781406343','Octagonal':'gid://shopify/Metaobject/248781439111','Other':'gid://shopify/Metaobject/248781471879','Oval':'gid://shopify/Metaobject/248781504647','Pentagonal':'gid://shopify/Metaobject/248781537415','Rectangular':'gid://shopify/Metaobject/248781570183','Round':'gid://shopify/Metaobject/246382690439','Semicircular':'gid://shopify/Metaobject/248781602951','Square':'gid://shopify/Metaobject/248781635719','Star':'gid://shopify/Metaobject/248781668487','Trapezoidal':'gid://shopify/Metaobject/248781701255','Triangular':'gid://shopify/Metaobject/248781734023'
};
const SHOPIFY_CELEBRATION_METAOBJECTS = {
  '4th of July':'gid://shopify/Metaobject/246394060935','Anniversary':'gid://shopify/Metaobject/248781766791','Baby gender reveal':'gid://shopify/Metaobject/248781799559','Baby shower':'gid://shopify/Metaobject/247775133831','Birthday':'gid://shopify/Metaobject/247775166599','Christmas':'gid://shopify/Metaobject/248781832327','Concert':'gid://shopify/Metaobject/248781865095','Conference':'gid://shopify/Metaobject/248781897863','Congratulations':'gid://shopify/Metaobject/248781930631','Easter':'gid://shopify/Metaobject/247775199367',"Father's Day":'gid://shopify/Metaobject/248781963399','Get well soon':'gid://shopify/Metaobject/246382657671','Graduation':'gid://shopify/Metaobject/248781996167','Halloween':'gid://shopify/Metaobject/248782028935',"Mother's Day":'gid://shopify/Metaobject/247775232135','New baby':'gid://shopify/Metaobject/247775264903','New home':'gid://shopify/Metaobject/246382755975','Other':'gid://shopify/Metaobject/248782061703','Retirement':'gid://shopify/Metaobject/248782094471','Summer':'gid://shopify/Metaobject/248782127239','Thank you':'gid://shopify/Metaobject/246382788743','Theater performance':'gid://shopify/Metaobject/248782160007','Travel':'gid://shopify/Metaobject/248782192775',"Valentine's day":'gid://shopify/Metaobject/248782225543','Wedding':'gid://shopify/Metaobject/247775101063'
};
const SHOPIFY_LIGHTING_METAOBJECTS = {
  // Verified against the store 2026-06-30: 248750932103 = Illuminated, 246448423047 =
  // Non-illuminated (these two were previously swapped, publishing the wrong value).
  'Illuminated':'gid://shopify/Metaobject/248750932103','Non-illuminated':'gid://shopify/Metaobject/246448423047','Other':'gid://shopify/Metaobject/248782258311'
};

// Every categorised EB piece is artificial — set shopify.plant-material = Artificial
// automatically (not surfaced in Airtable/the tool). Set in its own productUpdate so
// a category that rejects this attribute can't drop the other metafields.
const SHOPIFY_PLANT_MATERIAL_ARTIFICIAL = 'gid://shopify/Metaobject/245698396295';
// Wreaths are synthetic — auto-set shopify.material = Synthetic on every Wreath (own update).
const SHOPIFY_MATERIAL_SYNTHETIC = 'gid://shopify/Metaobject/248782291079';

// Season (shopify.season) — Wreaths only (AFP has no Season attribute). App field is a
// multi-select; "All Season" maps to the All-Season metaobject.
const SHOPIFY_SEASON_METAOBJECTS = {
  'Spring':'gid://shopify/Metaobject/246382723207','Summer':'gid://shopify/Metaobject/248712691847','Fall':'gid://shopify/Metaobject/248712790151','Winter':'gid://shopify/Metaobject/248712953991','All Season':'gid://shopify/Metaobject/248712986759'
};
// Suitable space (shopify.suitable-space) — Wreaths only (AFP uses suitable-location).
// Airtable "Indoor/Outdoor" single-select → Indoor=Indoors, Outdoor=Outdoors, Both=both.
const SHOPIFY_SUITABLE_SPACE = { Indoors:'gid://shopify/Metaobject/214182723719', Outdoors:'gid://shopify/Metaobject/214182658183' };
function mapSuitableSpace(v){
  if (v === 'Indoor') return [SHOPIFY_SUITABLE_SPACE.Indoors];
  if (v === 'Outdoor') return [SHOPIFY_SUITABLE_SPACE.Outdoors];
  if (v === 'Both') return [SHOPIFY_SUITABLE_SPACE.Indoors, SHOPIFY_SUITABLE_SPACE.Outdoors];
  return [];
}
// Indoor/Outdoor → custom.indoor_outdoor (list.single_line_text_field, choices Indoor/Outdoor).
// UNIVERSAL: written on ALL products since AFP has no suitable-space taxonomy attribute;
// wreaths ALSO get the native shopify.suitable-space (above). Both = [Indoor, Outdoor].
function mapIndoorOutdoorList(v){
  if (v === 'Indoor') return ['Indoor'];
  if (v === 'Outdoor') return ['Outdoor'];
  if (v === 'Both') return ['Indoor', 'Outdoor'];
  return [];
}

// The Shopify Wreaths category exposes only "Material" (no Decoration/Planter material
// attributes), so for wreaths we fold the chosen Decoration + Planter materials INTO
// shopify.material, crosswalked to the nearest Material-taxonomy value. Each entry is
// [Material taxonomy label, TaxonomyValue id]; the metaobject is reused-by-label or
// lazily created (see resolveWreathMaterialGids). EB values with no good Material match
// are omitted here and therefore ignored (Capiz, Feathers, Sequins, Wax, Candle,
// Lights, Basket). 'Synthetic' is always added separately.
const WREATH_MATERIAL_TAX = {
  // direct matches (EB value === Material taxonomy value)
  'Fabric':['Fabric',585],'Resin':['Resin',877],'Metal':['Metal',601],'Silk':['Silk',22531],'Ceramic':['Ceramic',643],
  'Wool':['Wool',51],'Plastic':['Plastic',626],'Wood':['Wood',625],'Acrylic':['Acrylic',67],'Aluminum':['Aluminum',1637],
  'Bamboo':['Bamboo',22509],'Brass':['Brass',656],'Bronze':['Bronze',16936],'Canvas':['Canvas',605],'Cardboard':['Cardboard',773],
  'Chrome':['Chrome',665],'Concrete':['Concrete',929],'Copper':['Copper',666],'Cork':['Cork',596],'Cotton':['Cotton',40],
  'Faux fur':['Faux fur',22513],'Faux leather':['Faux leather',52],'Felt':['Felt',22514],'Glass':['Glass',640],'Hemp':['Hemp',22518],
  'Iron':['Iron',860],'Jute':['Jute',22519],'Latex':['Latex',830],'Leather':['Leather',558],'Marble':['Marble',941],
  'Medium density fiberboard (MDF)':['Medium density fiberboard (MDF)',1853],'Nylon':['Nylon',44],'Other':['Other',372],
  'Paper':['Paper',548],'Plush':['Plush',559],'Polyester':['Polyester',45],'Polypropylene (PP)':['Polypropylene (PP)',589],
  'Polyvinyl chloride (PVC)':['Polyvinyl chloride (PVC)',617],'Porcelain':['Porcelain',814],'Rattan':['Rattan',22527],
  'Rubber':['Rubber',764],'Satin':['Satin',22529],'Silicone':['Silicone',809],'Stainless steel':['Stainless steel',620],
  'Stone':['Stone',876],'Suede':['Suede',22532],'Synthetic':['Synthetic',22533],'Velour':['Velour',22537],
  'Velvet':['Velvet',22538],'Vinyl':['Vinyl',624],
  // close-match crosswalks (no exact Material value)
  'Cast iron':['Iron',860],'Crystal':['Glass',640],'Melamine':['Plastic',626],'Papier-mâché':['Paper',548],
  'Steel':['Metal',601],'Terracotta':['Clay',879],'Veneer':['Wood',625],'Zinc':['Metal',601],
  'Grapevine':['Wood',625],'Pine':['Wood',625],'Galvanized Steel':['Metal',601]
};

// Build a wreath's shopify.material GID list: always Synthetic, PLUS the chosen
// Decoration + Planter materials mapped to Material-taxonomy metaobjects. Wreaths only;
// AFP keeps its own decoration/planter keys.
// The Material attribute allows ONE metaobject per taxonomy value, so we RESOLVE BY
// taxonomy_reference: index existing shopify--material metaobjects by the TaxonomyValue
// they reference and reuse them (e.g. "Grapevine" already occupies Wood/625 — reuse it
// rather than fail trying to create a second metaobject for 625). Only create when no
// metaobject yet references that taxonomy value.
async function resolveWreathMaterialGids(body){
  const arr = (v) => Array.isArray(v) ? v : (v ? [v] : []);
  const picks = arr(body.decoration_material).concat(arr(body.planter_material));
  const targets = {};                                    // taxValueId -> canonical label (for creation)
  picks.forEach(v => { const t = WREATH_MATERIAL_TAX[v]; if (t) targets[t[1]] = t[0]; });
  const out = [SHOPIFY_MATERIAL_SYNTHETIC];
  const taxIds = Object.keys(targets);
  if (!taxIds.length) return out;
  // Index existing shopify--material metaobjects by their taxonomy_reference id.
  const byTax = {};
  try {
    let cursor = null;
    do {
      const data = await shopifyGraphql(`query($after:String){metaobjects(type:"shopify--material",first:250,after:$after){edges{node{id fields{key value}}}pageInfo{hasNextPage endCursor}}}`, { after: cursor });
      const conn = data && data.data && data.data.metaobjects; if (!conn) break;
      conn.edges.forEach(e => { const ref = (e.node.fields.find(f => f.key === 'taxonomy_reference') || {}).value; if (ref) byTax[ref.split('/').pop()] = e.node.id; });
      cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cursor);
  } catch (e) { console.warn('material lookup failed:', e.message); }
  for (const taxId of taxIds) {
    let gid = byTax[taxId];
    if (!gid) {
      try {
        const d = await shopifyGraphql(`mutation($mo:MetaobjectCreateInput!){metaobjectCreate(metaobject:$mo){metaobject{id}userErrors{field message}}}`,
          { mo: { type: 'shopify--material', fields: [{ key: 'label', value: targets[taxId] }, { key: 'taxonomy_reference', value: `gid://shopify/TaxonomyValue/${taxId}` }] } });
        gid = d && d.data && d.data.metaobjectCreate && d.data.metaobjectCreate.metaobject && d.data.metaobjectCreate.metaobject.id;
        if (gid) byTax[taxId] = gid;
        else console.warn('material create failed for', targets[taxId], JSON.stringify((d && d.data && d.data.metaobjectCreate && d.data.metaobjectCreate.userErrors) || (d && d.errors) || {}));
      } catch (e) { console.warn('material create error:', e.message); }
    }
    if (gid && !out.includes(gid)) out.push(gid);
  }
  return out;
}

// Which shopify-namespace taxonomy metafields are valid for each product category.
// Shopify REJECTS a productUpdate that sets a metafield outside the category's
// attribute set, so we filter by category before sending. color-pattern is treated
// as universal (works on uncategorised Add-ons too, preserving prior behaviour).
const CATEGORY_METAFIELD_KEYS = {
  'Artificial Flowering Plants': ['plant-name','suitable-location','arrangement','plant-container-type','stem-length','decoration-material','planter-material'],
  // The Shopify Wreaths taxonomy category (hg-3-76-2) has NO decoration-material or
  // planter-material attributes (those would fail the atomic productUpdate and drop the
  // category). Its valid attributes are Color/Pattern (universal), Plant name, Suitable
  // space, Season, Celebration type, Lighting options, Shape (+ auto Material/Plant
  // material). Decoration/planter material for wreaths folds into shopify.material instead.
  'Wreaths': ['plant-name','suitable-space','season','celebration-type','lighting-options','shape']
};

// ── Shopify taxonomy value IDs for lazy metaobject creation ───────────────────
// Used to create missing color-pattern / plant-name / suitable-location
// metaobjects on publish (existing ones are reused by label). Unknown labels
// fall back to the attribute's "Other" value.
const TAX_COLOR_MULTI = 2865; // Multicolor — base color for pattern-only metaobjects
const TAX_PATTERN = {'Abstract':24477,'Animal':24478,'Art':24479,'Bead & reel':24480,'Birds':2283,'Brick':24481,"Bull's eye":24482,'Camouflage':2866,'Characters':2867,'Checkered':2868,'Chevron':24483,'Chinoiserie':24484,'Christmas':2869,'Collage':24485,'Coral':24486,'Damask':24487,'Diagonal':24488,'Diamond':24489,"Dog's tooth":24490,'Dots':2870,'Egg & dart':24491,'Ethnic':24492,'Everlasting knot':24493,'Floral':2871,'Fret':24494,'Geometric':1868,'Guilloche':24495,'Hearts':2375,'Illusion':24496,'Lace':28170,'Leaves':2872,'Logo':24497,'Mosaic':24498,'Ogee':24499,'Organic':24500,'Other':24509,'Paisley':2873,'Plaid':24501,'Rainbow':24502,'Random':24503,'Scale':24504,'Scroll':24505,'Solid':2874,'Stars':2376,'Striped':2875,'Swirl':24506,'Text':1782,'Texture':24507,'Tie-dye':2876,'Trellis':24508,'Vehicle':1796};
const TAX_LOCATION = {'Balcony':10160,'Bathroom':10161,'Bedroom':10162,"Children's room":10163,'Corridor':10164,'Courtyard':10165,'Dining room':10166,'Entrance':19496,'Garage':10168,'Garden':10169,'Hallway':10170,'Kitchen':19497,'Laundry room':10172,'Living room':10173,'Other':19499,'Patio':10174,'Porch':10175,'Storage room':19498,'Toilet':10177};
const TAX_PLANT = {'Aeonium':7842,'Allium':7843,'Alocasia':7844,'Aloe vera':20438,'Amaryllis':7846,'Anthurium':7847,'Aralia':7848,'Aubergine':8603,'Bamboo':20439,'Basil':8604,'Bay leaves':8605,'Begonia':8532,'Bell pepper':8606,'Bird of paradise':8533,'Bonsai':7849,'Bougainvillea':7850,'Boxwood':20440,'Cactus':7852,'Calathea':7853,'Cherry':20441,'Cherry tomato':8607,'Chervil':8608,'Chives':8609,'Chrysanthemum':7855,'Cilantro':8610,'Coriander':8611,'Cotton':20442,'Courgette':8612,'Crocus':8534,'Cucumber':8613,'Curry leaves':8614,'Cyclamen':8535,'Daffodil':8536,'Dahlia':7856,'Daisy':8537,'Dandelion':8538,'Dill':8615,'Echeveria':7857,'Echinacea':20814,'Edelweiss':7858,'Eucalyptus':20443,'Fennel':8616,'Fern':8540,'Ficus':7859,'Fir':7860,'Forsythia':8541,'Galanthus':7861,'Gardenia':8542,'Geranium':8543,'Grape vine':8617,'Grass':20444,'Hibiscus':8544,'Honeysuckle':8546,'Hosta':8545,'Hyacinth':8547,'Hydrangea':7863,'Ivy':7864,'Jasmine':20815,'Lavender':20816,'Lily':8548,'Magnolia':7865,'Marigold':8549,'Marjoram':8618,'Mint':20819,'Miscanthus sinensis':7866,'Monstera':7867,'Olive':20445,'Orchid':7869,'Oregano':8620,'Other':20448,'Palm':7870,'Pampas grass':7871,'Pansy':8550,'Papyrus':7872,'Parsley':8621,'Peony':7873,'Petunia':8551,'Phalaenopsis':7874,'Philodendron':7875,'Pine':20446,'Poinsettia':7876,'Protea':7877,'Ranunculus':7878,'Rose':20447,'Rosemary':20820,'Rubber plant':8552,'Sage':8623,'Sansevieria':7880,'Spider plant':8553,'Sunflower':20817,'Sweet pea':8555,'Tarragon':8624,'Thyme':8625,'Tomato':20821,'Tulip':8556,'Venus flytrap':8557,'Violet':20818,'Water lily':7881,'Weeping fig':8559,'Wildflower':7882,'Willow':770,'Yarrow':8560,'Yucca':8561,'Zamioculcas':7883,'Zinnia':8562};

function shopifyGraphql(query, variables){
  return fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables })
  }).then(async r => {
    // A throttled or rejected call (429, 401, 5xx) comes back as errors, so callers that check
    // .errors don't mistake it for "no product with that SKU".
    const body = await r.json().catch(() => ({}));
    if (!r.ok) body.errors = [{ message: `Shopify HTTP ${r.status}` }].concat(body.errors || []);
    return body;
  });
}

// Every problem a mutation reported: HTTP/throttle errors as well as its userErrors. Checking only
// userErrors read a throttled call as success.
const gqlErrors = (data, mutation) => ((data && data.errors) || []).concat((data && data.data && data.data[mutation] && data.data[mutation].userErrors) || []);

// Resolve display labels to metaobject GIDs for a metaobject type, reusing existing
// entries by label (case-insensitive) and creating any missing ones. Non-fatal:
// a label that can't be resolved/created is simply skipped.
async function resolveMetaobjects(moType, labels, makeFields){
  const list = (Array.isArray(labels) ? labels : []).filter(Boolean);
  if (!list.length) return [];
  const existing = {}; let cursor = null;
  try {
    do {
      const data = await shopifyGraphql(`query($type:String!,$after:String){metaobjects(type:$type,first:250,after:$after){edges{node{id displayName}}pageInfo{hasNextPage endCursor}}}`, { type: moType, after: cursor });
      const conn = data && data.data && data.data.metaobjects; if (!conn) break;
      conn.edges.forEach(e => { existing[(e.node.displayName || '').toLowerCase()] = e.node.id; });
      cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cursor);
  } catch (e) { console.warn('Metaobject lookup failed for', moType, e.message); }
  const ids = [];
  for (const label of list){
    const key = label.toLowerCase();
    if (existing[key]) { ids.push(existing[key]); continue; }
    try {
      const data = await shopifyGraphql(`mutation($mo:MetaobjectCreateInput!){metaobjectCreate(metaobject:$mo){metaobject{id}userErrors{field message}}}`, { mo: { type: moType, fields: makeFields(label) } });
      const id = data && data.data && data.data.metaobjectCreate && data.data.metaobjectCreate.metaobject && data.data.metaobjectCreate.metaobject.id;
      if (id) { existing[key] = id; ids.push(id); }
      else console.warn('Metaobject create failed for', moType, label, JSON.stringify((data && data.data && data.data.metaobjectCreate && data.data.metaobjectCreate.userErrors) || (data && data.errors) || {}));
    } catch (e) { console.warn('Metaobject create error for', moType, label, e.message); }
  }
  return ids;
}

// ── Token stores ─────────────────────────────────────────────
let shopifyAccessToken = process.env.SHOPIFY_TOKEN || null;
let googleAccessToken  = null;
let googleRefreshToken = process.env.GOOGLE_REFRESH_TOKEN || null;
let googleTokenExpiry  = 0;

// ── Airtable helper ───────────────────────────────────────────
// Every call is counted by source (the route that triggered it, or opts.source) so real
// usage is visible at GET /airtable-usage and in the Render logs ("[airtable] ..." lines).
// Counts live in memory, so they reset when the server restarts or sleeps.
const atUsage = { since: new Date().toISOString(), total: 0, rejected: 0, bySource: {}, byDay: {} };
async function airtableReq(tablePath, opts = {}) {
  if (!AIRTABLE_TOKEN) throw new Error('AIRTABLE_TOKEN not configured on server');
  const { source: srcOpt, ...fetchOpts } = opts;
  const method = (fetchOpts.method || 'GET').toUpperCase();
  const source = srcOpt || (atCallCtx.getStore() || {}).source || 'background';
  const day = new Date().toISOString().slice(0, 10);
  atUsage.total++;
  atUsage.bySource[source] = (atUsage.bySource[source] || 0) + 1;
  atUsage.byDay[day] = (atUsage.byDay[day] || 0) + 1;
  console.log(`[airtable] ${method} via ${source} — #${atUsage.total} since ${atUsage.since}`);
  const url = tablePath.startsWith('https://')
    ? tablePath
    : `https://api.airtable.com/v0/${AT_BASE_ID}/${tablePath}`;
  const res = await fetch(url, {
    ...fetchOpts,
    headers: {
      'Authorization': 'Bearer ' + AIRTABLE_TOKEN,
      'Content-Type': 'application/json',
      ...(fetchOpts.headers || {})
    }
  });
  if (!res.ok) {
    if (res.status === 429) atUsage.rejected++;
    const err = await res.json().catch(() => ({}));
    throw new Error('Airtable error ' + res.status + ': ' + JSON.stringify(err));
  }
  const data = await res.json();
  // Any inventory write that returns records refreshes the server's copy of them.
  if (method !== 'GET' && tablePath.startsWith(AT_INVENTORY_TBL)) invCacheUpsert(data);
  return data;
}
const isBillingLimitError = e => /PUBLIC_API_BILLING_LIMIT_EXCEEDED/.test(String((e && e.message) || ''));

// ── Inventory cache ───────────────────────────────────────────
// The app re-downloads the whole inventory (3 calls at ~240 records) on every open,
// refresh and bin QR scan, and the webhooks looked records up one call at a time. The
// server now keeps one copy in memory instead:
//   • served without calling Airtable for INV_FRESH_MS after the last sync;
//   • after that, a DELTA sync fetches only records modified since (usually 1 call),
//     which picks up edits made directly in Airtable;
//   • a FULL reload every INV_FULL_MS (and on cold start) also drops deleted records;
//   • every inventory write that goes through this server updates the copy in place.
const INV_FRESH_MS = 10 * 60 * 1000;
const INV_FULL_MS  = 6 * 60 * 60 * 1000;
const invCache = { byId: new Map(), syncedAt: 0, fullAt: 0, loading: null, savedDuringLoad: new Map() };
// Writes made while a sync is running are newer than what it fetched: they're put back on its
// result, or a piece marked Sold during a reload showed as Listed again (as for mktCache).
function invCacheUpsert(data, { fromSync = false } = {}) {
  const recs = (data && Array.isArray(data.records)) ? data.records : [data];
  for (const r of recs) if (r && r.id && r.fields) {
    const rec = { id: r.id, createdTime: r.createdTime, fields: r.fields };
    invCache.byId.set(r.id, rec);
    if (!fromSync && invCache.loading) invCache.savedDuringLoad.set(r.id, rec);
  }
}
async function invFetchAll(formula, source) {
  let out = [], offset = null;
  do {
    let path = `${AT_INVENTORY_TBL}?pageSize=100`;
    if (formula) path += '&filterByFormula=' + encodeURIComponent(formula);
    if (offset) path += '&offset=' + encodeURIComponent(offset);
    const data = await airtableReq(path, { source });
    out = out.concat(data.records || []);
    offset = data.offset || null;
  } while (offset);
  return out;
}
// force: sync now even if fresh (delta unless a full reload is due); full: full reload now.
function invEnsure({ force = false, full = false } = {}) {
  const now = Date.now();
  if (!force && !full && invCache.fullAt && now - invCache.syncedAt < INV_FRESH_MS) return Promise.resolve();
  if (invCache.loading) return invCache.loading;
  invCache.loading = (async () => {
    const started = Date.now();
    let doFull = full || !invCache.fullAt || started - invCache.fullAt > INV_FULL_MS;
    if (!doFull) {
      try {
        // 1-minute overlap covers clock skew between this server and Airtable.
        const since = new Date(invCache.syncedAt - 60 * 1000).toISOString();
        invCacheUpsert({ records: await invFetchAll(`IS_AFTER(LAST_MODIFIED_TIME(), DATETIME_PARSE('${since}'))`, 'cache:delta') }, { fromSync: true });
      } catch (e) {
        if (isBillingLimitError(e)) throw e;
        console.warn('Inventory delta sync failed — falling back to a full reload:', e.message);
        doFull = true;
      }
    }
    if (doFull) {
      const recs = await invFetchAll(null, 'cache:full');
      invCache.byId = new Map();
      invCacheUpsert({ records: recs }, { fromSync: true });
      invCache.fullAt = started;
    }
    for (const [id, rec] of invCache.savedDuringLoad) invCache.byId.set(id, rec);
    invCache.syncedAt = started;
  })().catch(e => {
    // Airtable unreachable / over its monthly cap: if we already hold a copy, keep serving
    // it (the app stays browsable) and wait 2 minutes before trying again.
    if (!invCache.fullAt) throw e;
    console.warn('Inventory sync failed — serving the cached copy, retrying in 2 min:', e.message);
    invCache.syncedAt = Date.now() - INV_FRESH_MS + 2 * 60 * 1000;
  }).finally(() => { invCache.loading = null; invCache.savedDuringLoad.clear(); });
  return invCache.loading;
}
function invRecords() { return Array.from(invCache.byId.values()); }
function invFindBySku(sku) { return invRecords().filter(r => String((r.fields || {})['EB Number'] || '').trim() === sku); }

// ── Shipping delivery profiles ────────────────────────────────
// Shopify's weight-based rate engine collapses a multi-item cart into ONE rate, so a
// T1+T4 cart charges only T4 (~one box) instead of T1+T4 (~two boxes). Delivery profiles
// are the native fix: Shopify computes a rate PER profile and SUMS them at checkout. Each
// tier has its own profile holding a single US-wide flat rate, so assigning each variant
// to its tier's profile makes a mixed cart price additively (one box per arrangement).
//
// The tier is recovered from the synthetic ship-weight the publish payload already carries
// (5/15/28/45 lb ⇒ T1..T4 — same Effective Net Charge that drives the Airtable "Shipping
// Tier" formula). The tier→profile-GID mapping is NOT hardcoded: it lives in the Airtable
// "Shipping Profile Map" table so a future profile rebuild is a one-cell edit, no redeploy.
const SHIP_LB_TO_TIER = { 5: 'T1', 15: 'T2', 28: 'T3', 45: 'T4' };

// ── Local-only pieces (pickup / local delivery, cannot ship) ──────────────────
// The "Shipping Profile Map" row with Tier = LOCAL holds the GID of a Shopify delivery
// profile that has NO shipping zones/rates. With local pickup / local delivery enabled on the
// Omaha location, a variant in that profile can only be picked up or delivered locally —
// checkout shows "no shipping available" for an out-of-area address.
//
// NOTE: requires_shipping:false is NOT "local only". It tells Shopify the item isn't
// physical (like a gift card): checkout skips delivery entirely, charges $0 shipping, and
// accepts any buyer anywhere. That's how a Georgia buyer checked out a porch-planter set
// (order #1002). Local-only pieces must stay requires_shipping:true + the LOCAL profile.
const LOCAL_ONLY_TIER = 'LOCAL';
const LOCAL_ONLY_TAG = 'local-only';
const LOCAL_ONLY_NOTICE_HTML = '<p class="eb-local-only"><strong>Local pickup or delivery only (Omaha area).</strong> This piece is too large to ship, so it can’t be sent by mail or carrier. Please order only if you can pick it up or receive local delivery.</p>';

function withLocalOnlyNotice(html) {
  const s = html || '';
  return s.includes('eb-local-only') ? s : LOCAL_ONLY_NOTICE_HTML + s;
}
// Every listing ends with its EB number, so Patti and customers can match a Shopify page to the
// tag on the piece. Idempotent: an existing footer is replaced, never doubled.
const EB_ITEM_NUMBER_RE = /\s*<p class="eb-item-number">[\s\S]*?<\/p>/g;
function ebNumberFromSku(sku) {
  const m = String(sku || '').match(/^(EB-\d{2}[A-Z]{2}-[A-Z]{2,3}-\d{3})/i);
  return m ? m[1].toUpperCase() : '';
}
function withItemNumber(html, sku) {
  const eb = ebNumberFromSku(sku);
  const s = String(html || '').replace(EB_ITEM_NUMBER_RE, '');
  return eb ? s + '<p class="eb-item-number">Item number: ' + eb + '</p>' : s;
}
// Plain-text descriptions handed to Claude (marketing, SEO) don't need the item number.
function stripItemNumberText(text) {
  return String(text || '').replace(/\s*Item number:\s*EB-[A-Z0-9-]*\s*$/i, '');
}
function withLocalOnlyTag(tags) {
  const list = (Array.isArray(tags) ? tags : String(tags || '').split(',')).map(t => String(t).trim()).filter(Boolean);
  if (!list.some(t => t.toLowerCase() === LOCAL_ONLY_TAG)) list.push(LOCAL_ONLY_TAG);
  return list.join(', ');
}
// Same rule as the client: explicit Airtable "Delivery option" wins; blank defaults from Type.
function isLocalOnlyRecord(f) {
  const opt = (f && f['Delivery option']) || '';
  if (opt) return opt === 'Local only';
  return !!f && f['Type'] === 'Outdoor planter';
}
// Sales channels beyond Online Store and POS. The REST product create only publishes to those
// two, and each of these channels was filled once in bulk when it was set up, so every piece
// listed afterwards was missing from Google until it's published here. Local-only pieces stay
// off them: Google, Facebook and Shop shoppers expect shipping. Needs the write_publications scope.
const EXTRA_SALES_CHANNELS = [
  { name: 'Google & YouTube',     id: 'gid://shopify/Publication/203911430279' },
  { name: 'Facebook & Instagram', id: 'gid://shopify/Publication/198815481991' },
  { name: 'Shop',                 id: 'gid://shopify/Publication/189332422791' }
];
// publish = true adds the product to every extra channel, false removes it. Non-fatal: returns
// 'published' / 'unpublished' or 'failed: …' for the caller's response and logs the reason.
async function setExtraSalesChannels(productGid, sku, publish) {
  const op = publish ? 'publishablePublish' : 'publishableUnpublish';
  try {
    const data = await shopifyGraphql(`mutation($id:ID!,$input:[PublicationInput!]!){ ${op}(id:$id, input:$input){ userErrors { message } } }`,
      { id: productGid, input: EXTRA_SALES_CHANNELS.map(c => ({ publicationId: c.id })) });
    const errs = (data?.errors || data?.data?.[op]?.userErrors || []).map(e => e.message);
    if (errs.length) {
      const hint = errs.some(m => /access denied|write_publications/i.test(m)) ? ' (the Shopify app needs the write_publications scope)' : '';
      console.warn(`sales channels: ${op} for ${sku} failed — ${errs.join(', ')}${hint}`);
      return 'failed: ' + errs.join(', ') + hint;
    }
    console.log(`sales channels: ${sku} ${publish ? 'published to' : 'removed from'} ${EXTRA_SALES_CHANNELS.map(c => c.name).join(', ')}`);
    return publish ? 'published' : 'unpublished';
  } catch (e) {
    console.warn(`sales channels: ${op} for ${sku} failed —`, e.message);
    return 'failed: ' + e.message;
  }
}
async function getLocalOnlyProfileGid() {
  try { return (await getShippingProfileMap())[LOCAL_ONLY_TIER] || null; }
  catch (e) { console.warn('LOCAL profile lookup failed:', e.message); return null; }
}

// Cache the tiny tier→GID crosswalk briefly so we don't re-fetch on every publish, while
// still picking up an Airtable edit within the TTL (that's the whole point of not hardcoding).
let _shipProfileCache = { at: 0, map: null };
async function getShippingProfileMap() {
  const now = Date.now();
  if (_shipProfileCache.map && (now - _shipProfileCache.at) < 5 * 60 * 1000) return _shipProfileCache.map;
  const data = await airtableReq(AT_SHIP_PROFILE_MAP_TBL);
  const map = {};
  for (const rec of (data.records || [])) {
    const tier = String((rec.fields || {})['Tier'] || '').trim();
    const gid  = String((rec.fields || {})['Delivery Profile GID'] || '').trim();
    if (tier && gid) map[tier] = gid;
  }
  _shipProfileCache = { at: now, map };
  return map;
}

// Associate a freshly-created variant with its weight-tier delivery profile. Associating a
// variant with a profile auto-dissociates it from its previous one, so this is idempotent —
// re-publishing or fixing a mis-tiered piece is just the same call again, no cleanup step.
// Fully non-fatal: any miss (blank/unknown weight, missing crosswalk row, Shopify error) logs
// and leaves the variant on the General profile — it never blocks a publish.
//
// Local-only pieces (outdoor planters, anything too big to ship) go to the LOCAL profile
// instead of a weight tier: a Shopify profile with NO shipping rates, so checkout only offers
// local pickup / local delivery from the Omaha location and refuses any ship-to address.
async function assignShippingProfile(sku, variantGid, shipWeightLb, localOnly) {
  const tier = localOnly ? LOCAL_ONLY_TIER : SHIP_LB_TO_TIER[Number(shipWeightLb)];
  if (!tier) {
    console.warn(`ship profile: ${sku} has no recognized ship weight (${shipWeightLb}) — no tier profile assigned (stays on General; piece needs a shipping estimate).`);
    return false;
  }
  let profileGid;
  try {
    profileGid = (await getShippingProfileMap())[tier];
  } catch (e) {
    console.warn(`ship profile: crosswalk lookup failed for ${sku} (${e.message}) — stays on General.`);
    return false;
  }
  if (!profileGid) {
    console.warn(`ship profile: no Delivery Profile GID for tier ${tier} in Shipping Profile Map — ${sku} stays on General.`);
    return false;
  }
  try {
    const mutation = `mutation AssignVariantToProfile($profileId: ID!, $variantId: ID!) {
  deliveryProfileUpdate(id: $profileId, profile: { variantsToAssociate: [$variantId] }) {
    profile { id }
    userErrors { field message }
  }
}`;
    const data = await shopifyGraphql(mutation, { profileId: profileGid, variantId: variantGid });
    if (data?.errors) { console.warn(`ship profile GraphQL error for ${sku}:`, JSON.stringify(data.errors)); return false; }
    const errs = data?.data?.deliveryProfileUpdate?.userErrors || [];
    if (errs.length) { console.warn(`ship profile assign failed for ${sku}:`, errs.map(e => e.message).join(', ')); return false; }
    console.log(`ship profile: ${sku} → ${tier} (${profileGid})`);
    return true;
  } catch (e) {
    console.warn(`ship profile assign error for ${sku} (non-fatal):`, e.message);
    return false;
  }
}

// Write a variant's weight (lb). Used to replace the tier key with the real packed weight once the
// variant is safely in a tier profile (see lib/packed-weight.js). Returns true on success.
async function setVariantWeightLb(productGid, variantGid, lb, sku) {
  try {
    const d = await shopifyGraphql(`mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } }
}`, { productId: productGid, variants: [{ id: variantGid, inventoryItem: { measurement: { weight: { value: lb, unit: 'POUNDS' } } } }] });
    const errs = (d?.errors || []).concat(d?.data?.productVariantsBulkUpdate?.userErrors || []);
    if (errs.length) { console.warn(`packed weight: ${sku} not set (${errs.map(e => e.message).join(', ')}) — tier weight kept`); return false; }
    return true;
  } catch (e) {
    console.warn(`packed weight: ${sku} not set (${e.message}) — tier weight kept`);
    return false;
  }
}

// ── Google token helpers ──────────────────────────────────────
async function getValidGoogleToken() {
  if (googleAccessToken && Date.now() < googleTokenExpiry - 60000) {
    return googleAccessToken;
  }
  if (!googleRefreshToken) throw new Error('Google not connected — visit /drive-auth');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: googleRefreshToken,
      grant_type:    'refresh_token'
    })
  });
  const d = await r.json();
  if (!d.access_token) throw new Error('Google token refresh failed: ' + JSON.stringify(d));
  googleAccessToken = d.access_token;
  googleTokenExpiry = Date.now() + (d.expires_in || 3600) * 1000;
  return googleAccessToken;
}

async function driveRequest(path, opts = {}) {
  const token = await getValidGoogleToken();
  const url = path.startsWith('http') ? path : 'https://www.googleapis.com/drive/v3' + path;
  const res = await fetch(url, {
    ...opts,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...(opts.headers || {})
    }
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error('Drive API error ' + res.status + ': ' + JSON.stringify(err));
  }
  // 204 No Content — return empty object
  if (res.status === 204) return {};
  return res.json();
}

// ── EXIF orientation for Drive photos ──
// iPhone JPEGs are stored landscape with an EXIF "rotate me" flag (orientation 6/8/3).
// Drive's thumbnailLink ignores that flag, so thumbnails show sideways in the app even
// though the full photo (and the square crop sent to Shopify) is upright. We read just
// the first 128 KB of each JPEG (where EXIF lives) and return the flag so the page can
// rotate the thumbnail. Cached by file ID — a file's bytes don't change under its ID.
const exifOrientationCache = new Map();

function parseJpegOrientation(b) {
  if (b.length < 4 || b[0] !== 0xFF || b[1] !== 0xD8) return 1;
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xFF) {
    const marker = b[i + 1], len = b.readUInt16BE(i + 2);
    if (marker === 0xDA) break; // start of image data — no EXIF past here
    if (marker === 0xE1 && i + 10 <= b.length && b.toString('ascii', i + 4, i + 8) === 'Exif') {
      const t = i + 10;
      if (t + 8 > b.length) return 1;
      const le = b.toString('ascii', t, t + 2) === 'II';
      const r16 = o => le ? b.readUInt16LE(o) : b.readUInt16BE(o);
      const r32 = o => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
      const ifd = t + r32(t + 4);
      if (ifd + 2 > b.length) return 1;
      const n = r16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 10 > b.length) break;
        if (r16(e) === 0x0112) { const o = r16(e + 8); return o >= 1 && o <= 8 ? o : 1; }
      }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

async function driveExifOrientation(fileId, token) {
  if (exifOrientationCache.has(fileId)) return exifOrientationCache.get(fileId);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { 'Authorization': 'Bearer ' + token, 'Range': 'bytes=0-131071' }
  });
  if (!r.ok) return 1;
  const o = parseJpegOrientation(Buffer.from(await r.arrayBuffer()));
  if (exifOrientationCache.size > 20000) exifOrientationCache.clear();
  exifOrientationCache.set(fileId, o);
  return o;
}

// Adds `orientation` (1–8) to each JPEG in a Drive file list. Best-effort: a failed
// read just leaves the file at 1 (shown as-is), never fails the listing.
async function addExifOrientation(files) {
  const jpegs = files.filter(f => /jpe?g/i.test(f.mimeType || ''));
  if (!jpegs.length) return files;
  const token = await getValidGoogleToken();
  for (let i = 0; i < jpegs.length; i += 8) {
    await Promise.all(jpegs.slice(i, i + 8).map(async f => {
      try { f.orientation = await driveExifOrientation(f.id, token); } catch (e) { f.orientation = 1; }
    }));
  }
  return files;
}

// ── Deadline watch ───────────────────────────────────────────
// When each outside service the server depends on (Claude models, Shopify API version, Meta Graph
// API version, Node.js) stops working as it does today: see lib/deadlines.js. Read weekly by the
// "Deadline watch" GitHub Action, which opens an issue for anything due within 60 days.
// Cached for 6 hours (?fresh=1 to re-check): it reads three public pages and asks Shopify once.
const { checkDeadlines } = require('./lib/deadlines');
const deadlineCache = { at: 0, result: null };
app.get('/health/deadlines', async (req, res) => {
  try {
    if (!deadlineCache.result || req.query.fresh === '1' || Date.now() - deadlineCache.at > 6 * 60 * 60 * 1000) {
      deadlineCache.result = await checkDeadlines({ fetch, shopifyGraphql,
        claudeModels: [CLAUDE_MODEL, CLAUDE_FAST_MODEL], shopifyVersion: SHOPIFY_API_VERSION, metaVersion: META_GRAPH_VERSION });
      deadlineCache.at = Date.now();
    }
    res.json(deadlineCache.result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Health check ─────────────────────────────────────────────
app.get('/health', async (req, res) => {
  const checks = {
    server: 'ok',
    token_stored: !!shopifyAccessToken,
    google_connected: !!googleRefreshToken,
    airtable_token: !!AIRTABLE_TOKEN,
    shopify: 'unknown',
    timestamp: new Date().toISOString()
  };
  if (shopifyAccessToken && Date.now() - healthShopify.at < 60 * 1000) {
    Object.assign(checks, healthShopify.checks);
  } else if (shopifyAccessToken) {
    try {
      const r = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/shop.json`, {
        headers: { 'X-Shopify-Access-Token': shopifyAccessToken }
      });
      checks.shopify = r.ok ? 'ok' : 'error ' + r.status;
      if (r.ok) { const d = await r.json(); checks.shop_name = d.shop && d.shop.name; }
      // Report the scopes actually granted to THIS token — the only reliable way
      // to confirm a re-auth expanded permissions (the token string can stay the
      // same across re-consent). Flag whether write_inventory made it through.
      const sr = await fetch(`https://${SHOPIFY_STORE}/admin/oauth/access_scopes.json`, {
        headers: { 'X-Shopify-Access-Token': shopifyAccessToken }
      });
      if (sr.ok) {
        const sd = await sr.json();
        checks.granted_scopes = (sd.access_scopes || []).map(s => s.handle).sort();
        checks.write_inventory_granted = checks.granted_scopes.includes('write_inventory');
        checks.write_publications_granted = checks.granted_scopes.includes('write_publications');
      }
    } catch(e) { checks.shopify = 'error: ' + e.message; }
    const { shopify, shop_name, granted_scopes, write_inventory_granted, write_publications_granted } = checks;
    healthShopify = { at: Date.now(), checks: { shopify, shop_name, granted_scopes, write_inventory_granted, write_publications_granted } };
  } else {
    checks.shopify = 'no token — complete OAuth first';
  }
  res.json(checks);
});
// The Shopify part of /health is reused for a minute: every EB Master open calls /health, and
// each check is two Shopify calls from the store's shared rate budget.
let healthShopify = { at: 0, checks: null };
 
// ── Shopify OAuth ─────────────────────────────────────────────
app.get('/auth', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = `${SERVER_URL}/auth/callback`;
  // write_inventory/read_inventory are REQUIRED for inventorySetQuantities — without
  // them the inventory write is silently denied and products land at 0 available.
  // read_orders/read_customers power the sold-order lookup (buyer, address, amount,
  // tracking) for online sales — covers Shopify + Facebook/Instagram Shops, which
  // route their orders through Shopify. NOTE: plain read_orders only returns the last
  // 60 days of orders; older orders need read_all_orders (separate Shopify approval).
  // read_shipping/write_shipping are REQUIRED for deliveryProfileUpdate — without them
  // every weight-tier (T1–T4) and LOCAL profile assignment fails and pieces sit on the
  // General profile (and /apply-local-only refuses).
  // Changing this string requires re-running /auth so Shopify re-grants the scopes —
  // and the callback only holds the new token IN MEMORY: paste it into Render's
  // SHOPIFY_TOKEN or it's lost on the next restart/deploy.
  // write_publications lets a new listing publish itself to Google, Facebook and Shop.
  // read_reports lets the Marketing results report count shop visits from each channel.
  const scopes = 'read_products,write_products,read_inventory,write_inventory,read_orders,read_customers,read_shipping,write_shipping,read_publications,write_publications,read_reports';
  const authUrl = `https://${SHOPIFY_STORE}/admin/oauth/authorize?client_id=${SHOPIFY_API_KEY}&scope=${scopes}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;
  res.redirect(authUrl);
});
 
app.get('/auth/callback', async (req, res) => {
  const { code, hmac } = req.query;
  const params = Object.keys(req.query).filter(k => k !== 'hmac').sort().map(k => `${k}=${req.query[k]}`).join('&');
  const digest = crypto.createHmac('sha256', SHOPIFY_API_SECRET).update(params).digest('hex');
  if (digest !== hmac) return res.status(400).send('HMAC verification failed');
  try {
    const tokenRes = await fetch(`https://${SHOPIFY_STORE}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: SHOPIFY_API_KEY, client_secret: SHOPIFY_API_SECRET, code })
    });
    const tokenData = await tokenRes.json();
    if (tokenData.access_token) {
      shopifyAccessToken = tokenData.access_token;
      console.log('✓ Shopify OAuth complete. Copy the token from the callback page into Render → SHOPIFY_TOKEN (not logged: logs are not a place for secrets).');
      res.send(`<html><head><meta charset="utf-8">
        <link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display&family=Poppins:wght@300;400;500&display=swap" rel="stylesheet">
        <style>body{font-family:'Poppins',system-ui,sans-serif;background:#fbfaf9;color:#2b2622;padding:48px 40px;max-width:560px;margin:0 auto;line-height:1.7}h2{font-family:'DM Serif Display',Georgia,serif;font-weight:400;color:#bb8588;font-size:28px;margin-bottom:10px}p{color:#5b5248;font-size:14px}code{display:block;word-break:break-all;background:#f3f3f6;border:1px solid #e9e6e2;padding:10px 12px;border-radius:6px;font-size:13px;margin:8px 0;font-family:ui-monospace,Menlo,monospace}.warn{font-size:12px;color:#7a4a0a;background:#fefbec;border:1px solid #eea211;border-radius:6px;padding:10px 12px;margin-top:16px}</style>
        </head><body>
        <h2>✓ Shopify connected</h2>
        <p><strong>Make it permanent:</strong> copy the value below into Render as the <code style="display:inline;padding:2px 6px;margin:0">SHOPIFY_TOKEN</code> environment variable, then redeploy. After that, Shopify stays connected across server restarts and you won't need to do this again.</p>
        <code>${shopifyAccessToken}</code>
        <div class="warn">⚠ This is a secret — don't share or screenshot it for anyone. Once SHOPIFY_TOKEN is set in Render you can ignore this page.</div>
        <p style="margin-top:16px">You can close this tab and return to the Studio.</p>
        </body></html>`);
    } else {
      res.status(400).send('Failed to get access token: ' + JSON.stringify(tokenData));
    }
  } catch(e) { res.status(500).send('OAuth error: ' + e.message); }
});

// ── Google Drive OAuth ────────────────────────────────────────
// The Drive sign-in pages are open (they're opened as pages, which can't carry the passcode), so
// the callback checks the state it issued and that the new account can see EB's Drive before it
// replaces the connection: a stranger's own Google account can't take over (review, 2026-11-01).
const driveOauthStates = new Map(); // state → issued-at
// Issues an OAuth state. The sign-in pages are open routes, so old states are dropped and the
// map is capped: otherwise each visit to them added an entry that was never removed.
function oauthIssue(states, state) {
  for (const [k, at] of states) if (Date.now() - at > 15 * 60 * 1000) states.delete(k);
  while (states.size >= 50) states.delete(states.keys().next().value);
  states.set(state, Date.now());
}
app.get('/drive-auth', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = `${SERVER_URL}/drive-auth/callback`;
  const scopes = 'https://www.googleapis.com/auth/drive';
  const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth'
    + '?client_id=' + encodeURIComponent(GOOGLE_CLIENT_ID)
    + '&redirect_uri=' + encodeURIComponent(redirectUri)
    + '&response_type=code'
    + '&scope=' + encodeURIComponent(scopes)
    + '&access_type=offline'
    + '&prompt=consent'
    + '&state=' + state;
  oauthIssue(driveOauthStates, state);
  res.redirect(authUrl);
});

app.get('/drive-auth/callback', async (req, res) => {
  const { code, error, state } = req.query;
  if (error) return res.status(400).send('Google auth error: ' + error);
  const issued = driveOauthStates.get(state);
  driveOauthStates.delete(state);
  for (const [k, at] of driveOauthStates) if (Date.now() - at > 15 * 60 * 1000) driveOauthStates.delete(k);
  if (!issued || Date.now() - issued > 15 * 60 * 1000) return res.status(400).send('This sign-in link has expired. Start again from EB Master.');
  try {
    const redirectUri = `${SERVER_URL}/drive-auth/callback`;
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id:     GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri:  redirectUri,
        grant_type:    'authorization_code'
      })
    });
    const d = await r.json();
    if (d.access_token) {
      const sees = await fetch(`https://www.googleapis.com/drive/v3/files/${CUT_DRIVE_FOLDER}?fields=id&supportsAllDrives=true`, { headers: { 'Authorization': 'Bearer ' + d.access_token } });
      if (!sees.ok) return res.status(403).send('That Google account cannot see the Eternal Blooms Drive folders, so Drive was not reconnected. Sign in with the account that owns them.');
      googleAccessToken  = d.access_token;
      if (d.refresh_token) googleRefreshToken = d.refresh_token;  // prompt=consent returns one each time; never overwrite with undefined
      googleTokenExpiry  = Date.now() + (d.expires_in || 3600) * 1000;
      console.log('✓ Google Drive OAuth complete. Copy the refresh token from the callback page into Render → GOOGLE_REFRESH_TOKEN (not logged).');
      res.send(`<html><head><meta charset="utf-8">
        <link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display&family=Poppins:wght@300;400;500&display=swap" rel="stylesheet">
        <style>body{font-family:'Poppins',system-ui,sans-serif;background:#fbfaf9;color:#2b2622;padding:48px 40px;max-width:560px;margin:0 auto;line-height:1.7}h2{font-family:'DM Serif Display',Georgia,serif;font-weight:400;color:#bb8588;font-size:28px;margin-bottom:10px}p{color:#5b5248;font-size:14px}code{display:block;word-break:break-all;background:#f3f3f6;border:1px solid #e9e6e2;padding:10px 12px;border-radius:6px;font-size:13px;margin:8px 0;font-family:ui-monospace,Menlo,monospace}.warn{font-size:12px;color:#7a4a0a;background:#fefbec;border:1px solid #eea211;border-radius:6px;padding:10px 12px;margin-top:16px}.muted{font-size:12px;color:#aea498;margin-top:20px}a{color:#bb8588}</style>
        </head><body>
        <h2>✓ Google Drive connected</h2>
        <p><strong>Make it permanent:</strong> copy the value below into Render as the <code style="display:inline;padding:2px 6px;margin:0">GOOGLE_REFRESH_TOKEN</code> environment variable, then redeploy. After that, Drive stays connected across server restarts.</p>
        <code>${googleRefreshToken || '(no refresh token returned — visit /drive-auth again)'}</code>
        <div class="warn">⚠ This is a secret — don't share or screenshot it for anyone. Once GOOGLE_REFRESH_TOKEN is set in Render you can ignore this page.</div>
        <p style="margin-top:16px">You can close this tab and return to the Studio.</p>
        <p class="muted">Health check: <a href="/health">/health</a></p>
        </body></html>`);
    } else {
      res.status(400).send('Failed to get Google token: ' + JSON.stringify(d));
    }
  } catch(e) { res.status(500).send('Google OAuth error: ' + e.message); }
});

// ── Drive: check connection status ───────────────────────────
app.get('/drive-status', async (req, res) => {
  if (!googleRefreshToken) {
    return res.json({ connected: false });
  }
  try {
    await getValidGoogleToken();
    res.json({ connected: true });
  } catch(e) {
    res.json({ connected: false, error: e.message });
  }
});

// ── Drive: list unsorted files in Listing Photos folder root ──
app.get('/drive-list-unsorted', async (req, res) => {
  const { folderId } = req.query;
  if (!folderId) return res.status(400).json({ error: 'folderId required' });
  try {
    const mimeFilter = "(mimeType contains 'image/' or mimeType contains 'video/')";
    const query = `'${folderId}' in parents and ${mimeFilter} and trashed = false`;

    let files = [];
    let pageToken = null;
    do {
      let url = '/files?pageSize=100'
        + '&q=' + encodeURIComponent(query)
        + '&fields=nextPageToken,files(id,name,mimeType,thumbnailLink,webViewLink,properties,size)'
        + '&orderBy=name%20desc';
      if (pageToken) url += '&pageToken=' + pageToken;
      const data = await driveRequest(url);
      files = files.concat(data.files || []);
      pageToken = data.nextPageToken || null;
    } while (pageToken);

    const unsorted = files.filter(f => {
      const props = f.properties || {};
      return props.sorted !== 'true';
    });
    await addExifOrientation(unsorted);

    res.json({ files: unsorted, total: unsorted.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Drive: ensure subfolder path exists, return folder ID ────
async function ensureFolder(parentId, folderName) {
  const query = `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${folderName.replace(/'/g, "\\'")}' and trashed = false`;
  const data = await driveRequest('/files?q=' + encodeURIComponent(query) + '&fields=files(id,name)');
  if (data.files && data.files.length > 0) return data.files[0].id;
  const created = await driveRequest('/files', {
    method: 'POST',
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId]
    })
  });
  return created.id;
}

// ── Drive: apply sort to one or more files ───────────────────
app.post('/drive-sort-files', async (req, res) => {
  const { rootFolderId, fileIds, season, type, holiday } = req.body;
  if (!rootFolderId || !fileIds || !fileIds.length || !season || !type) {
    return res.status(400).json({ error: 'rootFolderId, fileIds, season, and type are required' });
  }

  try {
    const seasonFolderId = await ensureFolder(rootFolderId, season);
    const typeFolderId   = await ensureFolder(seasonFolderId, type);

    const results = [];
    for (const fileId of fileIds) {
      try {
        const meta = await driveRequest(`/files/${fileId}?fields=parents,name`);
        const currentParents = (meta.parents || []).join(',');

        const properties = { sorted: 'true', season, type };
        if (holiday && holiday !== 'None') properties.holiday = holiday;

        const moveUrl = `/files/${fileId}`
          + '?addParents=' + typeFolderId
          + (currentParents ? '&removeParents=' + currentParents : '')
          + '&fields=id,name,parents,properties';

        const updated = await driveRequest(moveUrl, {
          method: 'PATCH',
          body: JSON.stringify({ properties })
        });

        results.push({ fileId, success: true, name: updated.name, folderId: typeFolderId });
      } catch(fileErr) {
        results.push({ fileId, success: false, error: fileErr.message });
      }
    }

    const allOk = results.every(r => r.success);
    res.json({ success: allOk, results, seasonFolderId, typeFolderId });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Drive: rename files with EB number ───────────────────────
app.post('/drive-assign-eb', async (req, res) => {
  const { fileIds, ebNumber } = req.body;
  if (!fileIds || !fileIds.length || !ebNumber) {
    return res.status(400).json({ error: 'fileIds and ebNumber are required' });
  }

  try {
    const results = [];
    for (let i = 0; i < fileIds.length; i++) {
      const fileId = fileIds[i];
      try {
        const meta = await driveRequest(`/files/${fileId}?fields=name,properties`);
        const ext = meta.name.includes('.') ? '.' + meta.name.split('.').pop().toLowerCase() : '';
        const seq = String(i + 1).padStart(2, '0');
        const newName = `${ebNumber}_${seq}${ext}`;

        const updated = await driveRequest(`/files/${fileId}?fields=id,name,properties`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: newName,
            properties: { ...(meta.properties || {}), eb_number: ebNumber }
          })
        });

        results.push({ fileId, success: true, oldName: meta.name, newName: updated.name });
      } catch(fileErr) {
        results.push({ fileId, success: false, error: fileErr.message });
      }
    }
    res.json({ success: results.every(r => r.success), results });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Drive: move a piece's photo folder between buckets (Sorted → Published / Sold) ──
// Keeps the "Listing media sorted" folder picker lean: published pieces move to Published,
// sold pieces (from ANY channel — the trigger is Airtable Status) move to Sold.
// Idempotent: if the folder already lives under the destination it's a no-op. Removes the
// folder from ALL current parents and adds the destination, so it works from wherever the
// folder currently sits. The Drive folder ID is stable across moves, so Airtable's stored
// "Drive Folder ID" (and photo loading by that ID) keeps working.
const DRIVE_BUCKETS = {
  sorted:    '1eBdFF0uzt6zsBYCG344xSyochu6ApL0s', // Listing media sorted
  published: '19f9Sb47CN64eaqBpz7iWrjiNjtgcREnu', // Published
  sold:      '1RT7hCfO2PJcNnSRiC2Y6pUDaIHWcPhUu'  // Sold
};
app.post('/drive-move-folder', async (req, res) => {
  const { folderId, destination } = req.body || {};
  if (!folderId) return res.status(400).json({ error: 'folderId required' });
  const destId = DRIVE_BUCKETS[destination] || (/^[\w-]{20,}$/.test(destination || '') ? destination : null);
  if (!destId) return res.status(400).json({ error: 'destination must be one of: ' + Object.keys(DRIVE_BUCKETS).join(', ') + ' (or a folder id)' });
  try {
    const meta = await driveRequest(`/files/${folderId}?fields=id,name,parents&supportsAllDrives=true`);
    const current = meta.parents || [];
    if (current.includes(destId)) {
      return res.json({ success: true, moved: false, name: meta.name, note: 'already in destination' });
    }
    let url = `/files/${folderId}?addParents=${encodeURIComponent(destId)}&fields=id,name,parents&supportsAllDrives=true`;
    if (current.length) url += `&removeParents=${encodeURIComponent(current.join(','))}`;
    const updated = await driveRequest(url, { method: 'PATCH', body: JSON.stringify({}) });
    res.json({ success: true, moved: true, name: updated.name, parents: updated.parents });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Drive: list subfolders under a parent (for the stepped-workflow folder picker) ──
app.get('/drive-list-subfolders', async (req, res) => {
  const { parentId } = req.query;
  if (!parentId) return res.status(400).json({ error: 'parentId required' });
  try {
    const query = `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    let folders = [], pageToken = null;
    do {
      let url = '/files?pageSize=100&q=' + encodeURIComponent(query)
        + '&fields=nextPageToken,files(id,name)&orderBy=name';
      if (pageToken) url += '&pageToken=' + pageToken;
      const data = await driveRequest(url);
      folders = folders.concat(data.files || []);
      pageToken = data.nextPageToken || null;
    } while (pageToken);
    res.json({ folders, total: folders.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Drive: list image files in a specific folder ──
app.get('/drive-folder-images', async (req, res) => {
  const { folderId } = req.query;
  if (!folderId) return res.status(400).json({ error: 'folderId required' });
  try {
    const query = `'${folderId}' in parents and mimeType contains 'image/' and trashed = false`;
    let files = [], pageToken = null;
    do {
      let url = '/files?pageSize=100&q=' + encodeURIComponent(query)
        + '&fields=nextPageToken,files(id,name,mimeType,thumbnailLink)&orderBy=name';
      if (pageToken) url += '&pageToken=' + pageToken;
      const data = await driveRequest(url);
      files = files.concat(data.files || []);
      pageToken = data.nextPageToken || null;
    } while (pageToken);
    await addExifOrientation(files);
    res.json({ files, total: files.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Drive: fetch full file content as base64 (for the Shopify upload / AI vision) ──
app.get('/drive-file-content', async (req, res) => {
  const { fileId } = req.query;
  if (!fileId) return res.status(400).json({ error: 'fileId required' });
  try {
    const token = await getValidGoogleToken();
    const meta = await driveRequest(`/files/${fileId}?fields=mimeType,name`);
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Drive download error ' + r.status });
    const buf = Buffer.from(await r.arrayBuffer());
    res.json({ data: buf.toString('base64'), mime: meta.mimeType || 'image/jpeg', name: meta.name });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Drive: upload a generated image (e.g. a square crop) into a folder ──
// Used to save the "_square_" listing crops alongside the untouched originals.
// If a file of the same name already exists in the folder, its bytes are
// updated in place so re-publishing a piece never piles up duplicates.
app.post('/drive-upload-image', async (req, res) => {
  const { folderId, name, dataBase64, mimeType, ebNumber, sourceFileId } = req.body;
  if (!folderId || !name || !dataBase64) return res.status(400).json({ error: 'folderId, name and dataBase64 are required' });
  try {
    const token = await getValidGoogleToken();
    const mime  = mimeType || 'image/jpeg';
    const bytes = Buffer.from(dataBase64, 'base64');
    const properties = { eb_number: ebNumber || '', variant: 'square' };
    if (sourceFileId) properties.source_file_id = sourceFileId;

    // Reuse an existing same-named file in the folder rather than duplicating it.
    const q = `name = '${name.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed = false`;
    const existing = await driveRequest('/files?q=' + encodeURIComponent(q) + '&fields=files(id)');
    const existingId = existing.files && existing.files[0] && existing.files[0].id;

    const metadata = existingId ? { name, properties } : { name, parents: [folderId], properties };
    const boundary = 'ebupload' + Date.now();
    const pre  = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` + JSON.stringify(metadata) + `\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`, 'utf8');
    const post = Buffer.from(`\r\n--${boundary}--`, 'utf8');
    const body = Buffer.concat([pre, bytes, post]);

    const uploadUrl = existingId
      ? `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=multipart&fields=id,name`
      : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name`;
    const up = await fetch(uploadUrl, {
      method: existingId ? 'PATCH' : 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
    if (!up.ok) { const t = await up.text().catch(() => ''); throw new Error('Drive upload failed ' + up.status + ': ' + t.slice(0, 200)); }
    const out = await up.json();
    res.json({ success: true, id: out.id, name: out.name, updated: !!existingId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Airtable: inventory endpoints ────────────────────────────

// GET /airtable/inventory — fetch all inventory records (paginated)
// Served from the inventory cache as ONE response (no offset, so the app's paging loop
// ends after one request). ?refresh=1 syncs changes first; ?refresh=full reloads all.
app.get('/airtable/inventory', async (req, res) => {
  try {
    await invEnsure({ force: req.query.refresh === '1', full: req.query.refresh === 'full' });
    res.json({ records: invRecords() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /airtable/inventory/:id — fetch single inventory record
app.get('/airtable/inventory/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await invEnsure();
    const cached = invCache.byId.get(id);
    if (cached) return res.json(cached);
    const data = await airtableReq(`${AT_INVENTORY_TBL}/${id}`);
    invCacheUpsert(data);
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Airtable call counts since the server last started, by source and by day, plus the
// inventory cache's state. The workspace is on the Team plan (upgraded from Free, 2026-10).
app.get('/airtable-usage', (req, res) => {
  res.json({ ...atUsage, cache: { records: invCache.byId.size,
    lastSync: invCache.syncedAt ? new Date(invCache.syncedAt).toISOString() : null,
    lastFullReload: invCache.fullAt ? new Date(invCache.fullAt).toISOString() : null } });
});

// POST /airtable/inventory — create (or upsert) an inventory record.
// Upserts on EB Number so the SAME SKU can never spawn a duplicate record — e.g. a
// double-submit, a slow-network retry, or two rapid creates that computed the same
// next EB number. If a record with this EB Number already exists it is UPDATED in
// place (atomic, via Airtable performUpsert); otherwise a new record is created.
// "Mark as sold" already updates by record id, so this closes the remaining gap:
// duplicate EB Numbers can no longer be created. Records without an EB Number
// (shouldn't happen for inventory) fall back to a plain create.
app.post('/airtable/inventory', async (req, res) => {
  const { fields } = req.body;
  if (!fields) return res.status(400).json({ error: 'fields required' });
  try {
    if (fields['EB Number']) {
      const data = await airtableReq(AT_INVENTORY_TBL, {
        method: 'PATCH',
        body: JSON.stringify({
          performUpsert: { fieldsToMergeOn: ['EB Number'] },
          records: [{ fields }],
          typecast: true
        })
      });
      // Return the single record in the same shape a plain create returns.
      return res.json((data.records && data.records[0]) || data);
    }
    const data = await airtableReq(AT_INVENTORY_TBL, {
      method: 'POST',
      body: JSON.stringify({ fields, typecast: true })
    });
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH /airtable/inventory/:id — update inventory record
app.patch('/airtable/inventory/:id', async (req, res) => {
  const { id } = req.params;
  const { fields } = req.body;
  if (!id || !fields) return res.status(400).json({ error: 'id and fields required' });
  try {
    const data = await airtableReq(`${AT_INVENTORY_TBL}/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ fields, typecast: true })
    });
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Airtable: costs endpoints ─────────────────────────────────

// Costs and Bins are read whole and kept for 10 minutes; writes through this server update the copy.
// Opening Costs, Cost Summary (every cost record, every year) or Bins used to read Airtable each
// time, against its monthly call cap (health check, 2026-11-03). Edits made in Airtable itself
// show up within 10 minutes. Returned as one page, so the app's paging loop stops after one call.
function tableCache(path, sort) {
  const c = { records: null, at: 0, loading: null };
  c.get = async () => {
    if (c.records && Date.now() - c.at < 10 * 60 * 1000) return c.records;
    if (!c.loading) c.loading = (async () => {
      let out = [], offset = null;
      do {
        const data = await airtableReq(path + (path.includes('?') ? '&' : '?') + 'pageSize=100' + (offset ? '&offset=' + encodeURIComponent(offset) : ''));
        out = out.concat(data.records || []);
        offset = data.offset || null;
      } while (offset);
      c.records = out.sort(sort); c.at = Date.now();
      return c.records;
    })().catch(e => { if (!c.records) throw e; return c.records; }) // Airtable down: keep the last copy
      .finally(() => { c.loading = null; });
    return c.loading;
  };
  c.upsert = rec => {
    if (!c.records || !rec || !rec.id) return;
    const i = c.records.findIndex(r => r.id === rec.id);
    if (i >= 0) c.records[i] = rec; else c.records.push(rec);
    c.records.sort(sort);
  };
  return c;
}
const byField = (f, dir) => (a, b) => dir * String(a.fields[f] ?? '').localeCompare(String(b.fields[f] ?? ''), undefined, { numeric: true });
const costsCache = tableCache(encodeURIComponent(AT_COSTS_TBL), byField('Date', -1));
const binsCache = tableCache('Bins', byField('Bin Number', 1));

// GET /airtable/costs — every cost record, newest first
app.get('/airtable/costs', async (req, res) => {
  try { res.json({ records: await costsCache.get() }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /airtable/costs — create new cost record
app.post('/airtable/costs', async (req, res) => {
  const { fields } = req.body;
  if (!fields) return res.status(400).json({ error: 'fields required' });
  try {
    const data = await airtableReq(encodeURIComponent(AT_COSTS_TBL), {
      method: 'POST',
      body: JSON.stringify({ fields, typecast: true })
    });
    costsCache.upsert(data);
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH /airtable/costs/:id — update cost record
app.patch('/airtable/costs/:id', async (req, res) => {
  const { id } = req.params;
  const { fields } = req.body;
  if (!id || !fields) return res.status(400).json({ error: 'id and fields required' });
  try {
    const data = await airtableReq(`${encodeURIComponent(AT_COSTS_TBL)}/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ fields, typecast: true })
    });
    costsCache.upsert(data);
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Airtable: Bins registry ─────────────────────────────────
// GET /airtable/bins — every printed bin, by number (all pages: one page stopped at 100 bins,
// and the next-number suggestion could repeat one already printed)
app.get('/airtable/bins', async (req, res) => {
  try { res.json({ records: await binsCache.get() }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /airtable/bins — register a newly printed bin
app.post('/airtable/bins', async (req, res) => {
  try {
    const { fields } = req.body;
    if (!fields) return res.status(400).json({ error: 'fields required' });
    // typecast lets Airtable auto-create a missing 'Type' single-select choice,
    // so adding a storage type to BM_TYPES needs no manual Airtable edit.
    const data = await airtableReq('Bins', {
      method: 'POST',
      body: JSON.stringify({ fields, typecast: true })
    });
    binsCache.upsert(data);
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Helper: look up collection ID by handle ──────────────────
async function getCollectionId(handle) {
  const customRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/custom_collections.json?handle=${handle}`, { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
  const customData = await customRes.json();
  if (customData.custom_collections && customData.custom_collections.length > 0) return customData.custom_collections[0].id;
  const smartRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/smart_collections.json?handle=${handle}`, { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
  const smartData = await smartRes.json();
  if (smartData.smart_collections && smartData.smart_collections.length > 0) return smartData.smart_collections[0].id;
  return null;
}
 
// ── Generate description ──────────────────────────────────────
app.post('/generate-description', async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server.' });
  const { eb_number, reference_name, type, season, holiday, colors, dimensions, materials, location, special, notes, images, florals, greenery } = req.body;
  // Florals/Greenery are NOT structured data — they only inform the copy. Real-touch florals
  // and premium greenery are upgrades worth touting; silk florals and standard greenery are
  // baseline and must NOT be called out.
  const premiumBits = [];
  if ((florals || '').toLowerCase() === 'real-touch') premiumBits.push('real-touch, lifelike flowers');
  if ((greenery || '').toLowerCase() === 'premium') premiumBits.push('premium greenery');
  const textPrompt = `You write product listings for Eternal Blooms Designs, a handmade artificial flower arrangement business. Each piece is handmade and one of a kind.

Write a Shopify product listing for this piece: a TITLE, a DESCRIPTION, and an SEO_META.

TITLE — a Shopify-SEO-optimized product title, BETWEEN 60 AND 80 CHARACTERS long (count the characters; this range optimizes for SEO and avoids search-result truncation — never go under 60 or over 80).
- Begin with the clearest PRIMARY KEYWORD — the exact term a shopper is most likely to search for (usually the arrangement type with its standout descriptor, e.g. "Fall Door Wreath", "Floral Centerpiece"). It must come at the very beginning.
- Use the Maker's working name / Reference name (in the piece details below) as your BASE, then refine and expand it into a polished, keyword-led title that satisfies these rules.
- Use Title Case (capitalize the first letter of every significant word).
- Write any numbers as digits (e.g. "3", never "three").
- Do NOT include any EB/SKU code, quotation marks, or the word "title".

DESCRIPTION — return as clean, minimal HTML; it is published directly as the Shopify product description. Aim for 150–400 words of scannable, engaging, boutique-style copy. Write ABOUT the piece, not the maker — no first person ("I", "my"), and no mention of Patti or any maker.
- FRONT-LOAD the single most compelling benefit in the first one or two sentences so mobile shoppers see it immediately, and include the PRIMARY KEYWORD in that opening sentence.
- Keep every paragraph to 2–3 sentences maximum to avoid walls of text on mobile.
- Use ONE short bold sub-header before the detail list (and optionally one more) to break up sections and create white space.
- Include a structured BULLET LIST of concrete details: colors, key flowers/materials, best display location, and seasonal or occasion fit. (Exact dimensions are appended automatically after your description — do NOT list them.)
- Naturally weave in keyword synonyms throughout for SEO, without keyword-stuffing.
- Allowed HTML tags ONLY, and with NO attributes: <p>, <strong>, <ul>, <li>, <br>. Use <p><strong>Sub-header</strong></p> for a bold header. Do NOT use markdown, heading tags, inline styles, classes, or any tag attributes.
- You may describe the piece as handmade and one-of-a-kind, but do NOT claim or imply it cannot be reproduced, recreated, or replicated. Never use phrasing such as "can never be exactly duplicated," "no two are ever the same," "impossible to recreate," or any similar wording suggesting the item is unrepeatable.
- Do NOT mention any business location, city, or state (e.g. Omaha, or Nebraska/NE), or where the piece is made or ships from.
- ${premiumBits.length ? 'Material quality to highlight as a genuine selling benefit: ' + premiumBits.join(' and ') + '. Weave it in naturally as an upgrade shoppers will value.' : 'Do NOT tout flower or greenery material grade — this piece uses baseline materials (standard silk flowers / standard greenery), which are not selling points.'}
- Return the HTML as a SINGLE LINE with no literal line breaks inside the JSON string.${images && images.length > 0 ? '\n\nPhoto(s) of the actual piece are attached — use what you can see in the photos to write the most accurate, keyword-rich title and description possible.' : ''}

Piece details:
- Type: ${type || 'arrangement'}
- Season: ${season || 'all season'}
- Occasion: ${holiday && holiday !== 'None' ? holiday : 'none'}
- Colors: ${colors || 'not specified'}
- Dimensions: ${dimensions || 'not specified'}
- Key materials / flowers: ${materials || 'not specified'}
- Best display location: ${location || 'not specified'}
- Maker notes: ${(notes || '') + (special ? ' ' + special : '') || 'none'}
- Maker's working name / Reference name (use this as the BASE for the title, refined and expanded for SEO; you may also draw on it for the description): ${reference_name || 'none'}

SEO_META — a Google meta description for search results, 140-160 characters. Must include 2-3 of the strongest keywords from the title. Describe the piece enticingly as if coaxing a click. Do not open with the exact title text. Do not exceed 160 characters.

Return ONLY valid JSON in exactly this shape, with no markdown, no code fences, and no text before or after:
{"title": "...", "description": "...", "seo_meta": "..."}`;

  let messageContent;
  if (images && images.length > 0) {
    messageContent = [];
    for (const img of images) {
      const validTypes = ['image/jpeg','image/png','image/gif','image/webp'];
      const mime = validTypes.includes(img.mime) ? img.mime : 'image/jpeg';
      messageContent.push({ type: 'image', source: { type: 'base64', media_type: mime, data: img.data } });
    }
    messageContent.push({ type: 'text', text: textPrompt });
  } else {
    messageContent = textPrompt;
  }

  try {
    const r = await fetch(CLAUDE_URL, {
      method: 'POST',
      headers: claudeHeaders(ANTHROPIC_API_KEY, CLAUDE_MODEL),
      body: claudeBody({ model: CLAUDE_MODEL, maxTokens: 6000, messages: [{ role: 'user', content: messageContent }] })
    });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: data.error?.message || 'Anthropic API error' });
    const raw = claudeReplyText(data);
    // Model is asked for {"title","description","seo_meta"} JSON; parse tolerantly and fall back to raw text.
    let title = '', description = '', seo_meta = '';
    const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
    const jsonStr = (s >= 0 && e > s) ? raw.slice(s, e + 1) : raw;
    let parsed = null;
    try { parsed = JSON.parse(jsonStr); }
    catch(_) {
      // The HTML description can occasionally arrive with literal line breaks that
      // break JSON.parse — collapse them and retry before giving up.
      try { parsed = JSON.parse(jsonStr.replace(/\r?\n/g, ' ')); } catch(__) {}
    }
    if (parsed) {
      title = (parsed.title || '').trim();
      description = (parsed.description || '').trim();
      seo_meta = (parsed.seo_meta || '').trim();
    } else { description = raw; }
    res.json({ success: true, title, description, seo_meta });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Clean up spelling/grammar ─────────────────────────────────
app.post('/cleanup-text', async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server.' });
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'text is required' });
  try {
    const r = await fetch(CLAUDE_URL, {
      method: 'POST',
      headers: claudeHeaders(ANTHROPIC_API_KEY, CLAUDE_FAST_MODEL),
      body: claudeBody({ model: CLAUDE_FAST_MODEL, maxTokens: 2000, messages: [{ role: 'user', content: `Fix any spelling and grammar errors in the text below. Keep the same meaning, tone, and style. Use sentence case: capitalize only the first word of each sentence and proper nouns (names, places, brands). Do NOT use Title Case — do not capitalize every word. Return ONLY the corrected text with no explanation, no quotes, no preamble.\n\n${text}` }] })
    });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: data.error?.message || 'Anthropic API error' });
    const cleaned = claudeReplyText(data) || text;
    res.json({ text: cleaned });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Spell-check reference name ───────────────────────────────
app.post('/spellcheck-name', async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured.' });
  const { text } = req.body;
  if (!text || !text.trim()) return res.json({ original: '', corrected: '', changed: false });
  try {
    const r = await fetch(CLAUDE_URL, {
      method: 'POST',
      headers: claudeHeaders(ANTHROPIC_API_KEY, CLAUDE_FAST_MODEL),
      body: claudeBody({ model: CLAUDE_FAST_MODEL, maxTokens: 2000, messages: [{ role: 'user', content: `You are a spell-checker for handcrafted floral arrangement names. Fix any spelling errors in the name below. Preserve the original capitalization style and meaning exactly. Return ONLY the corrected name — no explanation, no quotes, no extra words. If there are no errors, return it unchanged.\n\nName: ${text.trim()}` }] })
    });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: data.error?.message || 'Anthropic API error' });
    const corrected = claudeReplyText(data) || text.trim();
    res.json({ original: text.trim(), corrected, changed: corrected !== text.trim() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Parse receipt ─────────────────────────────────────────────
app.post('/parse-receipt', async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server.' });
  const { image_base64, mime_type, mode } = req.body;
  if (!image_base64) return res.status(400).json({ error: 'image_base64 is required' });
  const isMileage = mode === 'mileage';
  const isPdf = mime_type === 'application/pdf';

  const receiptPrompt = `You are reading a receipt image for a small business called Eternal Blooms Designs.
Extract the following information and return it as a JSON object with NO other text — no explanation, no markdown, just raw JSON.

Return exactly this structure:
{
  "vendor": "store or business name",
  "total": 0.00,
  "date": "YYYY-MM-DD",
  "description": "brief description of what was purchased",
  "payment_method": "Card" or "Cash" or "Venmo" or "Check" or "unknown",
  "suggested_category": one of: "Materials" or "Craft Show" or "Display" or "Tools" or "Business" or "Shipping" or "Other",
  "suggested_subcategory": one of these if category is Materials: "Flowers & stems" or "Ribbon & fabric" or "Containers & pots" or "Foam & structure" or "Wire & hardware" or "Rocks & fillers" or "Packaging" or "Other materials" — otherwise leave as ""
}

If you cannot read a value clearly, use null for numbers and "" for strings. If the date is unclear, use today's date in YYYY-MM-DD format.`;

  const mileagePrompt = `You are reading a handwritten mileage log or note for a small business called Eternal Blooms Designs.
Extract the trip information and return it as a JSON object with NO other text — no explanation, no markdown, just raw JSON.

Return exactly this structure:
{
  "description": "destination or trip description",
  "miles": 0,
  "date": "YYYY-MM-DD",
  "purpose": one of: "Craft show setup/breakdown" or "Client delivery" or "Materials pickup" or "Event/show day" or "Other business"
}

If multiple trips are visible, combine them into a total miles figure and summarize the description.
If you cannot read a value clearly, use null for numbers and "" for strings.`;

  let messageContent;
  if (isPdf) {
    messageContent = [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: image_base64 } }, { type: 'text', text: isMileage ? mileagePrompt : receiptPrompt }];
  } else {
    const validImageTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    const effectiveMime = validImageTypes.includes(mime_type) ? mime_type : 'image/jpeg';
    messageContent = [{ type: 'image', source: { type: 'base64', media_type: effectiveMime, data: image_base64 } }, { type: 'text', text: isMileage ? mileagePrompt : receiptPrompt }];
  }

  try {
    const r = await fetch(CLAUDE_URL, {
      method: 'POST',
      headers: claudeHeaders(ANTHROPIC_API_KEY, CLAUDE_MODEL),
      body: claudeBody({ model: CLAUDE_MODEL, maxTokens: 4000, messages: [{ role: 'user', content: messageContent }] })
    });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: data.error?.message || 'Anthropic API error' });
    const rawText = claudeReplyText(data) || '{}';
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    let parsed;
    try { parsed = JSON.parse(cleaned); } catch(parseErr) { return res.status(422).json({ error: 'Could not parse receipt — try a clearer photo or enter manually.', raw: rawText }); }
    res.json(parsed);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
 
// ── Mark product as sold ──────────────────────────────────────
app.post('/mark-sold', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Not authorized — complete OAuth first.' });
  const { shopify_url, eb_number } = req.body;
  if (!shopify_url && !eb_number) return res.status(400).json({ error: 'shopify_url or eb_number required' });
  if (eb_number) mktHandleSoldSoon(String(eb_number).trim()); // background: pins for this piece
  try {
    // Find the variant by EXACT SKU — one query instead of downloading the catalogue, and it
    // finds pieces past the first 250 products. Variant search tokenizes on hyphens, so only
    // equality counts (same guard as /mark-sale and publish).
    if (!eb_number) return res.json({ success: true, note: 'No EB number — Airtable updated only' });
    const lookup = await shopifyGraphql(
      `query($q:String!){ productVariants(first:10, query:$q){ edges { node { sku product { legacyResourceId } inventoryItem { id inventoryLevels(first:10) { edges { node { location { id } } } } } } } } }`,
      { q: `sku:${JSON.stringify(String(eb_number))}` }
    );
    if (lookup.errors) return res.status(502).json({ error: 'Shopify lookup failed: ' + JSON.stringify(lookup.errors).slice(0, 300) });
    const node = ((((lookup.data || {}).productVariants || {}).edges) || []).map(e => e.node).find(n => n && n.sku === eb_number);
    if (!node) return res.json({ success: true, note: 'Product not found in Shopify — Airtable updated only' });
    const productId = Number(node.product.legacyResourceId);
    // Set available to 0 at every location it's stocked at. REST inventory_levels/set.json
    // silently no-ops on 2026-04, which is what this route used before (see /create-product).
    const quantities = node.inventoryItem.inventoryLevels.edges.map(e => ({ inventoryItemId: node.inventoryItem.id, locationId: e.node.location.id, quantity: 0, changeFromQuantity: null }));
    if (quantities.length) {
      const inv = await shopifyGraphql(
        `mutation invSet($input:InventorySetQuantitiesInput!,$idem:String!){inventorySetQuantities(input:$input)@idempotent(key:$idem){userErrors{code field message}}}`,
        { input: { name: 'available', reason: 'correction', quantities }, idem: crypto.randomUUID() }
      );
      const invErrs = (inv.errors || []).concat((inv.data && inv.data.inventorySetQuantities && inv.data.inventorySetQuantities.userErrors) || []);
      if (invErrs.length) return res.status(502).json({ error: 'Shopify inventory not set to 0: ' + invErrs.map(e => e.message).join(', '), product_id: productId });
    }
    const soldCollectionId = await getCollectionId('sold-portfolio');
    if (soldCollectionId) {
      await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/collects.json`, {
        method: 'POST',
        headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ collect: { product_id: productId, collection_id: soldCollectionId } })
      });
    }
    res.json({ success: true, product_id: productId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Sale & Clearance: apply or remove a storefront markdown ──────────────────
// Sets the Shopify variant to a discounted price while keeping the ORIGINAL price
// as compare-at (the strikethrough the theme renders + "Sale" badge), and tags the
// product `Sale` or `Clearance` so the tag-driven Sale/Clearance smart collections
// pick it up. action:'remove' restores the original price (compare-at cleared) and
// strips both tags. Airtable is the record of the markdown (Sale status / Sale
// price ($) / Markdown (%) / Sale date) and is written by the client; this route
// only touches Shopify. Idempotent — safe to re-run or re-price an item already on
// sale. A SKU that isn't on Shopify yet returns success so Airtable still records it.
app.post('/mark-sale', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Not authorized — complete OAuth first.' });
  const { eb_number, action, sale_type, sale_price, original_price } = req.body || {};
  if (!eb_number) return res.status(400).json({ error: 'eb_number required' });
  const act = action === 'remove' ? 'remove' : 'apply';
  if (act === 'apply') {
    const sp = Number(sale_price), op = Number(original_price);
    if (!Number.isFinite(sp) || sp <= 0) return res.status(400).json({ error: 'sale_price must be a positive number' });
    if (!Number.isFinite(op) || op <= 0) return res.status(400).json({ error: 'original_price must be a positive number' });
    if (sp >= op) return res.status(400).json({ error: 'sale_price must be below the original price' });
    if (sale_type !== 'Sale' && sale_type !== 'Clearance') return res.status(400).json({ error: "sale_type must be 'Sale' or 'Clearance'" });
  }
  try {
    // 1) Find the variant + product by EXACT SKU (variant search tokenizes on hyphens,
    //    so we trust equality only — same guard the publish path uses).
    const lookup = await shopifyGraphql(
      `query($q:String!){ productVariants(first:10, query:$q){ edges { node { id sku price compareAtPrice product { id legacyResourceId handle tags } } } } }`,
      { q: `sku:${JSON.stringify(String(eb_number))}` }
    );
    if (lookup.errors) return res.status(502).json({ error: 'Shopify lookup failed: ' + JSON.stringify(lookup.errors).slice(0, 300) });
    const edges = (((lookup || {}).data || {}).productVariants || {}).edges || [];
    const node = edges.map(e => e.node).find(n => n && n.sku === eb_number && n.product);
    if (!node) return res.json({ success: true, note: 'Product not found in Shopify — Airtable updated only' });

    const variantId = node.id;
    const productGid = node.product.id;
    const productId = Number(node.product.legacyResourceId);
    const handle = node.product.handle;

    // 2) Compute the new variant price + compare-at.
    let newPrice, newCompareAt, addTag = null;
    if (act === 'apply') {
      newPrice = Number(sale_price).toFixed(2);
      // Compare-at is the ORIGINAL full price. If the item is ALREADY on sale (compare-at
      // set), keep that existing anchor so re-pricing a sale doesn't lose the true original;
      // otherwise use the caller's original_price (the Airtable Price ($)).
      const anchor = (node.compareAtPrice != null && Number(node.compareAtPrice) > 0)
        ? Number(node.compareAtPrice) : Number(original_price);
      newCompareAt = anchor.toFixed(2);
      addTag = sale_type;
    } else {
      // Remove: restore full price = compare-at if present, else caller's original_price,
      // else the current live price. Compare-at cleared.
      const restore = (node.compareAtPrice != null && Number(node.compareAtPrice) > 0)
        ? Number(node.compareAtPrice)
        : (Number.isFinite(Number(original_price)) && Number(original_price) > 0 ? Number(original_price) : Number(node.price));
      newPrice = restore.toFixed(2);
      newCompareAt = null;
    }

    // 3) Update the variant price + compare-at.
    const upd = await shopifyGraphql(
      `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!){ productVariantsBulkUpdate(productId: $productId, variants: $variants){ productVariants { id price compareAtPrice } userErrors { field message } } }`,
      { productId: productGid, variants: [{ id: variantId, price: newPrice, compareAtPrice: newCompareAt }] }
    );
    const vErr = (((upd || {}).data || {}).productVariantsBulkUpdate || {}).userErrors || (upd || {}).errors;
    if (vErr && vErr.length) return res.status(500).json({ error: 'Variant price update failed: ' + JSON.stringify(vErr) });

    // 4) Tags: keep exactly one of Sale/Clearance (or neither on remove). Remove first,
    //    then add, so switching Sale↔Clearance never leaves both tags on the product.
    // A failed tag change leaves the piece out of (or stuck in) the Sale/Clearance collection, so
    // it's reported; the price change above stands and running it again is safe.
    const tagErrs = [];
    const tagCheck = (d, op) => tagErrs.push(...(d.errors || []), ...((d.data && d.data[op] && d.data[op].userErrors) || []));
    const removeTags = ['Sale', 'Clearance'].filter(t => t !== addTag);
    if (removeTags.length) {
      tagCheck(await shopifyGraphql(`mutation($id: ID!, $tags: [String!]!){ tagsRemove(id: $id, tags: $tags){ userErrors { field message } } }`, { id: productGid, tags: removeTags }), 'tagsRemove');
    }
    if (addTag) {
      tagCheck(await shopifyGraphql(`mutation($id: ID!, $tags: [String!]!){ tagsAdd(id: $id, tags: $tags){ userErrors { field message } } }`, { id: productGid, tags: [addTag] }), 'tagsAdd');
    }
    if (tagErrs.length) return res.status(502).json({ error: 'Price updated, but the Sale/Clearance tag was not: ' + tagErrs.map(e => e.message).join(', ') + '. Try again.' });

    res.json({ success: true, product_id: productId, handle, action: act, price: newPrice, compare_at_price: newCompareAt, tag: addTag });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Shopify webhook: orders/create → auto-mark ONLINE sales as Sold in Airtable ──
// Online orders sync automatically here, so the "Mark as sold" tile is reserved for
// in-person sales (Facebook Marketplace, craft fairs, outdoor planters, etc.) which
// never create a Shopify order. We verify Shopify's HMAC over the raw body before
// trusting anything, then look up each line item's SKU (EB Number) in Airtable and
// set Status=Sold / Sales channel=Shopify / Date sold. Shopify already decremented
// inventory to 0 on order creation, so we don't touch inventory here.
app.post('/webhooks/orders-create', async (req, res) => {
  // 1) Verify the webhook is genuinely from Shopify (signed with our app secret).
  const sentHmac = req.get('X-Shopify-Hmac-Sha256') || '';
  const digest = crypto.createHmac('sha256', SHOPIFY_API_SECRET || '')
    .update(req.rawBody || Buffer.from(''))
    .digest('base64');
  let verified = false;
  try { verified = sentHmac.length > 0 && crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(sentHmac)); }
  catch { verified = false; }
  if (!verified) { console.warn('orders-create webhook: HMAC verification failed — rejecting'); return res.status(401).send('unauthorized'); }

  // 2) Process. Respond 200 on success; 500 on a transient Airtable error so Shopify
  //    retries. A SKU simply not found in Airtable is logged but NOT retried.
  const order = req.body || {};
  const orderRef = order.name || order.id || 'unknown';
  const dateSold = (order.created_at && String(order.created_at).slice(0, 10)) || undefined;
  const skus = [...new Set((order.line_items || [])
    .map(li => (li && li.sku ? String(li.sku).trim() : ''))
    .filter(s => /^EB-/i.test(s)))];

  if (!skus.length) { console.log(`orders-create ${orderRef}: no EB SKUs on order — nothing to sync`); return res.status(200).send('ok'); }

  let transientError = false, billingLimited = false;
  for (const sku of skus) {
    try {
      await invEnsure();
      const recs = invFindBySku(sku);
      if (!recs.length) { console.warn(`orders-create ${orderRef}: SKU ${sku} sold online but not found in Airtable — skipped`); continue; }
      if (recs.length > 1) console.warn(`orders-create ${orderRef}: SKU ${sku} matches ${recs.length} Airtable records — updating the first (${recs[0].id}); resolve the duplicate`);
      const fields = { 'Status': 'Sold', 'Sales channel': 'Shopify' };
      if (dateSold) fields['Date sold'] = dateSold;
      await airtableReq(`${AT_INVENTORY_TBL}/${recs[0].id}`, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
      console.log(`orders-create ${orderRef}: marked ${sku} as Sold (Shopify) in Airtable`);
      mktHandleSoldSoon(sku); // background: skip unposted drafts, point live pins at similar pieces
    } catch (e) {
      transientError = true;
      if (isBillingLimitError(e)) billingLimited = true;
      console.warn(`orders-create ${orderRef}: failed to update ${sku} in Airtable — ${e.message}`);
    }
  }
  // Over the monthly API cap, Shopify's retries (8 over ~4 h) can't succeed and each one
  // is another rejected call — acknowledge instead; the sale must be marked by hand.
  if (billingLimited) { console.warn(`orders-create ${orderRef}: Airtable monthly API limit reached — NOT retrying; mark the sale as Sold manually`); return res.status(200).send('ok'); }
  if (transientError) return res.status(500).send('airtable error — retry');
  res.status(200).send('ok');
});

// ── Shopify webhook: products/update → mirror Sale/Clearance state into Airtable ──
// Closes the loop the other direction: a markdown made DIRECTLY in Shopify admin (set
// a compare-at price, and/or add a `Sale`/`Clearance` tag) gets tracked in Airtable
// too — not just markdowns made from the app's Sale & Clearance screen. We read the
// product's price/compare-at + tags, derive the sale state, and reconcile the four
// Airtable fields (Sale status / Sale price ($) / Markdown (%) / Sale date).
//   • Writes ONLY to Airtable, never back to Shopify → it cannot loop with /mark-sale.
//   • Fires on EVERY product edit, so we read the record first and PATCH only when the
//     sale state actually changed — which also preserves the original Sale date across
//     unrelated edits (title, photos, inventory, etc.).
//   • Tag wins for the type; a compare-at markdown with no tag defaults to Sale.
//   • read_products (already granted) is the only scope needed.
app.post('/webhooks/products-update', async (req, res) => {
  // 1) Verify the webhook is genuinely from Shopify (signed with our app secret).
  const sentHmac = req.get('X-Shopify-Hmac-Sha256') || '';
  const digest = crypto.createHmac('sha256', SHOPIFY_API_SECRET || '')
    .update(req.rawBody || Buffer.from(''))
    .digest('base64');
  let verified = false;
  try { verified = sentHmac.length > 0 && crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(sentHmac)); }
  catch { verified = false; }
  if (!verified) { console.warn('products-update webhook: HMAC verification failed — rejecting'); return res.status(401).send('unauthorized'); }

  // 2) Derive the sale state from the product. One-of-a-kind pieces have a single
  //    EB-* variant; fall back to the first variant if the SKU isn't on that one.
  const product = req.body || {};
  const variants = Array.isArray(product.variants) ? product.variants : [];
  const v = variants.find(x => x && /^EB-/i.test(String(x.sku || ''))) || variants[0] || {};
  const sku = String(v.sku || '').trim();
  if (!/^EB-/i.test(sku)) return res.status(200).send('ok'); // not an EB piece — ignore

  const price = Number(v.price);
  const compareAt = (v.compare_at_price != null && v.compare_at_price !== '') ? Number(v.compare_at_price) : null;
  const onMarkdown = compareAt != null && Number.isFinite(compareAt) && Number.isFinite(price) && compareAt > price;
  const tags = String(product.tags || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  const hasClearance = tags.includes('clearance');
  const hasSale = tags.includes('sale');
  const onSale = onMarkdown || hasSale || hasClearance;
  const type = hasClearance ? 'Clearance' : 'Sale'; // tag wins; markdown w/o tag defaults to Sale
  const desiredStatus = onSale ? type : 'None';
  const desiredSalePrice = (onSale && Number.isFinite(price)) ? Number(price.toFixed(2)) : null;
  const desiredPctInt = onSale ? (onMarkdown ? Math.round((compareAt - price) / compareAt * 100) : 0) : null;
  // Can't determine a sale price (bad/blank price on a supposedly-on-sale item) — don't guess.
  if (onSale && desiredSalePrice == null) { console.warn(`products-update: SKU ${sku} looks on sale but has no usable price — skipped`); return res.status(200).send('ok'); }

  // 3) Reconcile into Airtable, but only when the sale state actually changed. The
  //    comparison uses the server's inventory cache, so the usual case (nothing changed
  //    — a photo, inventory, metafield or publish update) costs no Airtable call at all.
  try {
    await invEnsure();
    const recs = invFindBySku(sku);
    if (!recs.length) { console.log(`products-update: SKU ${sku} not in Airtable — skipped`); return res.status(200).send('ok'); }
    if (recs.length > 1) console.warn(`products-update: SKU ${sku} matches ${recs.length} Airtable records — updating the first (${recs[0].id}); resolve the duplicate`);
    const rec = recs[0];
    const f = rec.fields || {};
    const curStatus = f['Sale status'] || 'None';
    const curSalePrice = (f['Sale price ($)'] != null) ? Number(f['Sale price ($)']) : null;
    const curPctInt = (f['Markdown (%)'] != null) ? Math.round(Number(f['Markdown (%)']) * 100) : null;

    const statusChanged = curStatus !== desiredStatus;
    const priceChanged = onSale && (curSalePrice == null || Number(curSalePrice.toFixed(2)) !== desiredSalePrice);
    const pctChanged = onSale && (curPctInt !== desiredPctInt);
    if (!statusChanged && !priceChanged && !pctChanged) return res.status(200).send('ok'); // already in sync

    const fields = { 'Sale status': desiredStatus };
    if (onSale) {
      fields['Sale price ($)'] = desiredSalePrice;
      fields['Markdown (%)'] = desiredPctInt / 100;
      // Stamp Sale date only when the piece NEWLY enters a sale (or has none yet);
      // keep the original date when it was already on sale and just got re-priced.
      const wasOnSale = curStatus === 'Sale' || curStatus === 'Clearance';
      if (!wasOnSale || f['Sale date'] == null) fields['Sale date'] = new Date().toISOString().split('T')[0];
    } else {
      fields['Sale price ($)'] = null;
      fields['Markdown (%)'] = null;
      fields['Sale date'] = null;
    }
    await airtableReq(`${AT_INVENTORY_TBL}/${rec.id}`, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
    console.log(`products-update: SKU ${sku} → Sale status ${desiredStatus}${onSale ? ` @ $${desiredSalePrice} (${desiredPctInt}% off)` : ''} (synced from Shopify)`);
    res.status(200).send('ok');
  } catch (e) {
    console.warn(`products-update: failed to reconcile ${sku} — ${e.message}`);
    // Over the monthly API cap a retry can't succeed (it would just be another rejected
    // call) — acknowledge; the sale state re-syncs on the product's next update.
    if (isBillingLimitError(e)) return res.status(200).send('ok');
    return res.status(500).send('airtable error — retry');
  }
});

// POST /backfill-item-numbers — one-off pass that ends every active listing's description with
// its EB number (the same footer /create-product adds). Body: { dryRun: true } (default) reports
// what would change; { dryRun: false } writes. Idempotent — listings that already end with the
// right footer are skipped, so it is safe to run again.
app.post('/backfill-item-numbers', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify is not connected on the server yet — open /auth once to connect.' });
  const dryRun = (req.body || {}).dryRun !== false;
  const out = { dryRun, checked: 0, updated: 0, alreadyDone: 0, noEbSku: [], failed: [], sample: null };
  try {
    let cursor = null;
    do {
      const d = await shopifyGraphql(`query($after:String){products(first:50,after:$after,query:"status:active"){nodes{id title descriptionHtml variants(first:1){nodes{sku}}} pageInfo{hasNextPage endCursor}}}`, { after: cursor });
      const conn = d && d.data && d.data.products;
      if (!conn) throw new Error('Shopify product query failed: ' + JSON.stringify((d && d.errors) || d));
      for (const p of conn.nodes) {
        out.checked++;
        const sku = ((p.variants.nodes[0] || {}).sku) || '';
        if (!ebNumberFromSku(sku)) { out.noEbSku.push(p.title); continue; }
        const html = p.descriptionHtml || '';
        const next = withItemNumber(html, sku);
        if (next === html) { out.alreadyDone++; continue; }
        if (!out.sample) out.sample = { title: p.title, sku, ending: next.slice(-160) };
        if (dryRun) { out.updated++; continue; }
        const pu = await shopifyGraphql(`mutation($product:ProductUpdateInput!){ productUpdate(product:$product){ userErrors { message } } }`, { product: { id: p.id, descriptionHtml: next } });
        const errs = (pu && pu.errors) || (pu && pu.data && pu.data.productUpdate && pu.data.productUpdate.userErrors) || [];
        if (errs.length) out.failed.push({ sku, error: errs.map(e => e.message).join(', ') });
        else out.updated++;
        await new Promise(r => setTimeout(r, 250)); // stay well under Shopify's rate limit
      }
      cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cursor);
    res.json(out);
  } catch (e) {
    res.status(500).json({ ...out, error: e.message });
  }
});

// /backfill-packed-weight — puts the real packed weight (lib/packed-weight.js) on every
// non-archived listing so Pirate Ship imports a usable weight. Same safeguard as publish:
//   • A variant in a tier or Local only profile gets the real weight (those ignore weight).
//   • A variant on General is first moved to its tier profile, as publish would have done. If it
//     can't be (no tier, no profile row, Shopify refused) it's left exactly as it is, because
//     General prices by weight and the tier key keeps checkout charging the right amount.
//   • No Item weight (oz) in Airtable → left on the tier key and listed.
// Touches only the variant's weight and delivery profile. Idempotent — safe to run again.
//   POST { dryRun: true } (default) — what it would do, writes nothing
//   POST { dryRun: false } — starts the job; answers at once with 202
//   GET — the job's progress and result
let packedWeightJob = null;

async function planPackedWeight() {
  await invEnsure();
  const bySku = new Map();
  for (const r of invRecords()) {
    const eb = String((r.fields || {})['EB Number'] || '').trim();
    if (eb) bySku.set(eb, bySku.has(eb) ? null : r.fields); // null = duplicate EB number, never guessed
  }
  const tierProfileIds = new Set(Object.values(await getShippingProfileMap()));
  const plan = { checked: 0, rows: [] };
  let cursor = null;
  do {
    const d = await shopifyGraphql(`query($after:String){products(first:50,after:$after,query:"-status:archived"){nodes{id title variants(first:5){nodes{id sku deliveryProfile{id name} inventoryItem{measurement{weight{value unit}}}}}} pageInfo{hasNextPage endCursor}}}`, { after: cursor });
    const conn = d && d.data && d.data.products;
    if (!conn) throw new Error('Shopify product query failed: ' + JSON.stringify((d && d.errors) || d));
    for (const p of conn.nodes) for (const v of p.variants.nodes) {
      const sku = String(v.sku || '').trim();
      if (!/^EB-/i.test(sku)) continue;
      plan.checked++;
      const row = { sku, productId: p.id, variantId: v.id, profile: (v.deliveryProfile && v.deliveryProfile.name) || '' };
      const w = v.inventoryItem && v.inventoryItem.measurement && v.inventoryItem.measurement.weight;
      const toLb = { POUNDS: 1, OUNCES: 1 / 16, KILOGRAMS: 2.20462, GRAMS: 0.00220462 };
      row.currentLb = w && w.value != null ? Math.round(w.value * (toLb[w.unit] || 1) * 100) / 100 : null;
      const f = bySku.get(sku);
      if (f === undefined) { row.action = 'not-in-airtable'; plan.rows.push(row); continue; }
      if (f === null) { row.action = 'duplicate-in-airtable'; plan.rows.push(row); continue; }
      row.inTierProfile = !!(v.deliveryProfile && tierProfileIds.has(v.deliveryProfile.id));
      row.shipWeight = f['Shopify Ship Weight (lb)'];
      row.localOnly = isLocalOnlyRecord(f);
      row.newLb = packedWeightLb(f['Item weight (oz)'], f['Normal Shipping']);
      if (!row.inTierProfile && !row.localOnly && !SHIP_LB_TO_TIER[Number(row.shipWeight)]) row.action = 'stays-on-general';
      else if (row.newLb == null) row.action = row.inTierProfile ? 'no-item-weight' : 'move-to-tier-only';
      else if (row.inTierProfile && row.currentLb === row.newLb) row.action = 'already-done';
      else row.action = row.inTierProfile ? 'set-weight' : 'move-to-tier-and-set-weight';
      plan.rows.push(row);
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return plan;
}

function summarisePackedWeight(rows) {
  const counts = {};
  for (const r of rows) counts[r.action] = (counts[r.action] || 0) + 1;
  const list = a => rows.filter(r => r.action === a).map(r => r.sku);
  return { counts, staysOnGeneral: list('stays-on-general'), noItemWeight: list('no-item-weight').concat(list('move-to-tier-only')),
    notInAirtable: list('not-in-airtable'), duplicateInAirtable: list('duplicate-in-airtable'),
    sample: rows.filter(r => r.action === 'set-weight' || r.action === 'move-to-tier-and-set-weight').slice(0, 8)
      .map(r => ({ sku: r.sku, from: r.currentLb, to: r.newLb, profile: r.profile })) };
}

app.get('/backfill-packed-weight', (req, res) => {
  if (!packedWeightJob) return res.json({ status: 'never run — POST { dryRun: true } to preview' });
  res.json(packedWeightJob);
});

app.post('/backfill-packed-weight', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify is not connected on the server yet — open /auth once to connect.' });
  const dryRun = (req.body || {}).dryRun !== false;
  if (!dryRun && packedWeightJob && packedWeightJob.status === 'running') return res.status(409).json({ error: 'A run is already going — GET /backfill-packed-weight for progress.', job: packedWeightJob });
  if (dryRun) {
    try { const plan = await planPackedWeight(); return res.json({ dryRun: true, checked: plan.checked, ...summarisePackedWeight(plan.rows) }); }
    catch (e) { return res.status(500).json({ error: e.message }); }
  }
  packedWeightJob = { status: 'running', startedAt: new Date().toISOString(), checked: null, toDo: null, done: 0, movedToTier: 0, weightsSet: 0, couldNotMove: [], failed: [] };
  const job = packedWeightJob;
  res.status(202).json({ started: true, check: 'GET /backfill-packed-weight', job });
  (async () => {
    try {
      const plan = await planPackedWeight();
      const work = plan.rows.filter(r => ['set-weight', 'move-to-tier-and-set-weight', 'move-to-tier-only'].includes(r.action));
      job.checked = plan.checked;
      job.toDo = work.length;
      for (const r of work) {
        if (!r.inTierProfile) {
          if (await assignShippingProfile(r.sku, r.variantId, r.shipWeight, r.localOnly)) job.movedToTier++;
          else { job.couldNotMove.push(r.sku); job.done++; continue; } // still on General: weight untouched
        }
        if (r.newLb != null) {
          if (await setVariantWeightLb(r.productId, r.variantId, r.newLb, r.sku)) job.weightsSet++;
          else job.failed.push(r.sku);
        }
        job.done++;
        await new Promise(ok => setTimeout(ok, 250)); // stay well under Shopify's rate limit
      }
      const after = await planPackedWeight();
      job.after = summarisePackedWeight(after.rows).counts;
      job.status = 'done';
    } catch (e) { job.status = 'failed'; job.error = e.message; }
    job.finishedAt = new Date().toISOString();
  })();
});

// /backfill-alt-text — fills in alt text on every non-archived product's photos from the product
// title (see lib/alt-text.js). Only blank alt text or a bare file name ("IMG_0609.MOV") is
// replaced; alt text someone wrote by hand is left alone. Idempotent — safe to run again.
//
// Photos are written one at a time through the REST product-image endpoint, which needs only
// write_products. (GraphQL fileUpdate would need write_files, which the Listing Tool app's token
// doesn't have.) At Shopify's REST pace of ~2 calls a second a full store takes about 30 minutes,
// so a real run works in the background:
//   POST { dryRun: true } (default) — counts, a sample, and the videos that still need alt text
//   POST { dryRun: false, limit?: N } — starts the job (optionally only the first N products that
//        need it); answers at once with 202
//   GET — the job's progress and result
// Videos can't be changed through REST; they're listed (media id + alt) so they can be fixed
// with fileUpdate from a token that has write_files. New videos already get alt text on upload.
let altTextJob = null;

async function scanAltText(limit) {
  const scan = { products: 0, media: 0, alreadyHasAlt: 0, notReady: 0, images: [], videos: [] };
  let cursor = null, productsWithWork = 0;
  do {
    const d = await shopifyGraphql(`query($after:String){products(first:10,after:$after,query:"-status:archived"){nodes{legacyResourceId title media(first:60){nodes{id alt mediaContentType status}}} pageInfo{hasNextPage endCursor}}}`, { after: cursor });
    const conn = d && d.data && d.data.products;
    if (!conn) throw new Error('Shopify product query failed: ' + JSON.stringify((d && d.errors) || d));
    for (const p of conn.nodes) {
      if (limit && productsWithWork >= limit) return scan;
      scan.products++;
      let imageIndex = 0, hasWork = false;
      for (const m of p.media.nodes) {
        scan.media++;
        const kind = m.mediaContentType;
        const alt = mediaAlt(p.title, kind, kind === 'IMAGE' ? imageIndex : 0);
        if (kind === 'IMAGE') imageIndex++;
        if (!needsAlt(m.alt)) { scan.alreadyHasAlt++; continue; }
        if (m.status !== 'READY') { scan.notReady++; continue; }
        if (!alt) continue;
        hasWork = true;
        if (kind === 'IMAGE') {
          scan.images.push({ productId: p.legacyResourceId, before: m.alt || '', alt, title: p.title });
        } else {
          scan.videos.push({ id: m.id, before: m.alt || '', alt });
        }
      }
      if (hasWork) productsWithWork++;
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return scan;
}

// REST image ids aren't the GraphQL media ids, so each product's photos are read back from REST
// (in position order, the same order mediaAlt numbers them) and only the ones still missing
// alt text are written. Returns { updated, failed: [messages] }.
async function restCall(method, path, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}${path}`, {
      method,
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (r.status === 429) { await new Promise(res => setTimeout(res, (Number(r.headers.get('retry-after')) || 2) * 1000)); continue; }
    const text = await r.text().catch(() => '');
    if (!r.ok) throw new Error(`HTTP ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }
  throw new Error('rate limited 4 times');
}

async function fixProductPhotoAlt(productId, title) {
  const out = { updated: 0, failed: [] };
  const data = await restCall('GET', `/products/${productId}/images.json`);
  const imgs = (data.images || []).slice().sort((a, b) => (a.position || 0) - (b.position || 0));
  for (let i = 0; i < imgs.length; i++) {
    if (!needsAlt(imgs[i].alt)) continue;
    const alt = mediaAlt(title, 'IMAGE', i);
    if (!alt) continue;
    try {
      await restCall('PUT', `/products/${productId}/images/${imgs[i].id}.json`, { image: { id: imgs[i].id, alt } });
      out.updated++;
    } catch (e) { out.failed.push(`image ${imgs[i].id}: ${e.message}`); }
    await new Promise(r => setTimeout(r, 550)); // REST allows ~2 calls a second
  }
  return out;
}

app.get('/backfill-alt-text', (req, res) => {
  if (!altTextJob) return res.json({ status: 'not started since the last restart' });
  res.json(altTextJob);
});

app.post('/backfill-alt-text', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify is not connected on the server yet — open /auth once to connect.' });
  const body = req.body || {};
  const dryRun = body.dryRun !== false;
  const limit = Number.isFinite(Number(body.limit)) && Number(body.limit) > 0 ? Math.floor(Number(body.limit)) : 0;
  if (!dryRun && altTextJob && altTextJob.status === 'running') return res.status(409).json({ error: 'A run is already going — GET /backfill-alt-text for progress.', job: altTextJob });
  if (dryRun) {
    try {
      const s = await scanAltText(limit);
      return res.json({ dryRun: true, products: s.products, media: s.media, alreadyHasAlt: s.alreadyHasAlt, notReady: s.notReady,
        imagesToUpdate: s.images.length, sample: s.images.slice(0, 6).map(i => ({ before: i.before, after: i.alt })),
        videosNeedingAlt: s.videos.length, videos: s.videos });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }
  altTextJob = { status: 'running', startedAt: new Date().toISOString(), limit: limit || null, imagesToUpdate: null, updated: 0, failed: [], videosNeedingAlt: null, videos: [] };
  const job = altTextJob;
  res.status(202).json({ started: true, check: 'GET /backfill-alt-text', job });
  (async () => {
    try {
      const s = await scanAltText(limit);
      job.imagesToUpdate = s.images.length;
      job.videosNeedingAlt = s.videos.length;
      job.videos = s.videos;
      const byProduct = new Map();
      for (const img of s.images) if (!byProduct.has(img.productId)) byProduct.set(img.productId, img.title);
      job.productsToUpdate = byProduct.size;
      job.productsDone = 0;
      for (const [productId, title] of byProduct) {
        try {
          const r = await fixProductPhotoAlt(productId, title);
          job.updated += r.updated;
          for (const f of r.failed) { job.failedCount = (job.failedCount || 0) + 1; if (job.failed.length < 50) job.failed.push({ title, error: f }); }
        } catch (e) {
          job.failedCount = (job.failedCount || 0) + 1;
          if (job.failed.length < 50) job.failed.push({ title, error: e.message });
        }
        job.productsDone++;
      }
      job.status = 'done';
    } catch (e) {
      job.status = 'error';
      job.error = e.message;
    }
    job.finishedAt = new Date().toISOString();
    console.log(`backfill-alt-text: ${job.status} — ${job.updated}/${job.imagesToUpdate} photos updated, ${job.failedCount || 0} failed, ${job.videosNeedingAlt} videos still need alt text`);
  })();
});

// ── Make an existing listing local-only (backfill / fix) ──────────────────────
// POST { sku }. Converts a live product to local-only, the same as publishing it fresh:
// LOCAL delivery profile, requires_shipping back ON (so checkout offers pickup / local
// delivery instead of skipping delivery), the local-only notice at the top of the description,
// and the local-only tag. Idempotent — safe to run again on a piece that's already converted.
app.post('/apply-local-only', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify is not connected on the server yet — open /auth once to connect.' });
  const sku = String((req.body || {}).sku || '').trim();
  if (!sku) return res.status(400).json({ error: 'sku is required' });
  if (!(await getLocalOnlyProfileGid())) return res.status(400).json({ error: 'No LOCAL row in the Airtable "Shipping Profile Map" table — create the "Local only" delivery profile in Shopify and add its GID there first.' });
  try {
    const look = await shopifyGraphql(`query($q:String!){ productVariants(first:10, query:$q){ nodes { id sku inventoryItem { id } product { id descriptionHtml } } } }`, { q: `sku:${JSON.stringify(sku)}` });
    // Exact match only — variant search tokenizes on hyphens.
    const v = (look?.data?.productVariants?.nodes || []).find(n => n && n.sku === sku);
    if (!v) return res.status(404).json({ error: `No Shopify variant with SKU ${sku}` });
    const steps = {};
    // Profile first, then flip requires_shipping on — so the variant is never shippable on General.
    if (!(await assignShippingProfile(sku, v.id, null, true))) {
      return res.status(502).json({ success: false, sku, error: 'Could not assign the LOCAL delivery profile (see server log) — nothing else was changed.' });
    }
    steps.profile = 'LOCAL';
    const inv = await shopifyGraphql(`mutation($id:ID!,$input:InventoryItemInput!){ inventoryItemUpdate(id:$id, input:$input){ userErrors { message } } }`, { id: v.inventoryItem.id, input: { requiresShipping: true } });
    const invErrs = inv?.errors || inv?.data?.inventoryItemUpdate?.userErrors || [];
    steps.requiresShipping = invErrs.length ? 'failed: ' + invErrs.map(e => e.message).join(', ') : 'true';
    const html = v.product.descriptionHtml || '';
    if (html.includes('eb-local-only')) steps.notice = 'already present';
    else {
      const pu = await shopifyGraphql(`mutation($product:ProductUpdateInput!){ productUpdate(product:$product){ userErrors { message } } }`, { product: { id: v.product.id, descriptionHtml: withLocalOnlyNotice(html) } });
      const puErrs = pu?.errors || pu?.data?.productUpdate?.userErrors || [];
      steps.notice = puErrs.length ? 'failed: ' + puErrs.map(e => e.message).join(', ') : 'added';
    }
    const tg = await shopifyGraphql(`mutation($id:ID!,$tags:[String!]!){ tagsAdd(id:$id, tags:$tags){ userErrors { message } } }`, { id: v.product.id, tags: [LOCAL_ONLY_TAG] });
    const tgErrs = tg?.errors || tg?.data?.tagsAdd?.userErrors || [];
    steps.tag = tgErrs.length ? 'failed: ' + tgErrs.map(e => e.message).join(', ') : 'added';
    steps.salesChannels = await setExtraSalesChannels(v.product.id, sku, false);
    const ok =!Object.values(steps).some(s => String(s).startsWith('failed'));
    console.log(`apply-local-only ${sku}:`, JSON.stringify(steps));
    res.status(ok ? 200 : 207).json({ success: ok, sku, steps });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Order fulfillment: open Shopify orders → packing reference ────────────────
// Pulls OPEN + UNFULFILLED orders straight from Shopify and joins each line item
// to its Airtable record so the app can show a quick PACKING REFERENCE: the real
// item weight, the actual product dimensions, and the "Normal Shipping" box size.
// PirateShip's own Shopify app imports the orders — so this is NOT a CSV export;
// it's the bench reference the Shopify order can't give, because the Shopify
// weight field carries our DIM-lb shipping-tier value, not the true weight.
// Read-only. Missing fields are returned WITH per-item warnings, never dropped.
app.get('/orders/open', async (req, res) => {
  if (!shopifyAccessToken) return res.status(400).json({ error: 'Shopify is not connected on the server yet — open /auth once to connect.' });
  try {
    // 1) Fetch open, unfulfilled orders from Shopify (most recent first).
    const fields = 'id,name,email,created_at,cancelled_at,fulfillment_status,shipping_address,line_items';
    const url = `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/orders.json?status=open&fulfillment_status=unshipped&limit=250&fields=${encodeURIComponent(fields)}`;
    const oRes = await fetch(url, { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
    if (!oRes.ok) {
      const body = await oRes.text().catch(() => '');
      const hint = (oRes.status === 401 || oRes.status === 403)
        ? ' — the read_orders scope may be missing; reconnect Shopify via /auth.' : '';
      return res.status(oRes.status).json({ error: `Shopify orders fetch failed (${oRes.status})${hint}`, detail: body.slice(0, 300) });
    }
    const oData = await oRes.json();
    const orders = (oData.orders || []).filter(o => !o.cancelled_at);

    // 2) Collect unique SKUs across all orders and look up shipping data from
    //    Airtable (batched OR-filter queries, capped so the formula stays short).
    //    Match ANY non-empty SKU against Airtable's EB Number — not just EB-*
    //    prefixed ones — so test SKUs (e.g. TEST-T1) and any future naming still
    //    join. Unmatched SKUs are reported per-item as "not found", not skipped.
    const skuSet = new Set();
    for (const o of orders) for (const li of (o.line_items || [])) {
      const s = (li.sku || '').trim();
      if (s) skuSet.add(s);
    }
    const WANT = ['EB Number', 'Reference name', 'Normal Shipping', 'Item weight (oz)', 'Width (in)', 'Height (in)', 'Depth (in)', 'Type', 'Delivery option'];
    const shipBySku = {};
    if (skuSet.size) {
      await invEnsure();
      for (const r of invRecords()) {
        const f = r.fields || {}, eb = String(f['EB Number'] || '').trim();
        if (eb && skuSet.has(eb)) shipBySku[eb] = Object.fromEntries(WANT.map(k => [k, f[k]]).filter(([, v]) => v !== undefined));
      }
    }

    // 3) Shape each order + line item as a packing reference: real item weight
    //    (oz, plus a lb convenience value), the actual product dimensions, and the
    //    "Normal Shipping" box size. Missing fields become warnings, not blockers.
    const num = (v) => (v != null && v !== '' && !isNaN(Number(v))) ? Number(v) : null;
    const out = orders.map(o => {
      const sa = o.shipping_address || {};
      const orderWarnings = [];
      // Local-only line items are KEPT (they used to be filtered out with requires_shipping:false,
      // which hid order #1002 from this list) and flagged so they're never boxed and shipped.
      const items = (o.line_items || [])
        .map(li => {
          const sku = (li.sku || '').trim();
          const rec = shipBySku[sku];
          const warnings = [];
          const localOnly = li.requires_shipping === false || (!!rec && isLocalOnlyRecord(rec));
          let normalShipping = null, itemWeightOz = null, pounds = null, actualDims = null;
          if (!sku) {
            warnings.push('Line item has no SKU — add one in Shopify so it can match Airtable');
          } else if (!rec) {
            warnings.push(`SKU ${sku} not found in Airtable`);
          } else {
            normalShipping = rec['Normal Shipping'] || null;
            if (!normalShipping) warnings.push("No 'Normal Shipping' box size in Airtable");
            itemWeightOz = num(rec['Item weight (oz)']);
            if (itemWeightOz != null && itemWeightOz > 0) pounds = Math.round((itemWeightOz / 16) * 10) / 10;
            else warnings.push('No item weight in Airtable');
            const w = num(rec['Width (in)']), h = num(rec['Height (in)']), d = num(rec['Depth (in)']);
            if (w != null || h != null || d != null) actualDims = { width: w, height: h, depth: d };
            else warnings.push('No actual dimensions in Airtable');
          }
          return {
            sku, title: li.name || li.title || '', quantity: li.quantity || 1,
            reference: rec ? (rec['Reference name'] || null) : null,
            itemWeightOz, pounds, actualDims, normalShipping,
            found: !!rec, localOnly, warnings
          };
        });
      const localCount = items.filter(it => it.localOnly).length;
      if (localCount) orderWarnings.push(`LOCAL ONLY — do not ship. Arrange pickup or local delivery with the buyer${o.shipping_address ? ' (this order has a ship-to address — confirm they can pick up, or refund)' : ''}.`);
      if (!o.shipping_address && localCount < items.length) orderWarnings.push('No shipping address on this order');
      return {
        orderId: o.name || String(o.id),
        createdAt: o.created_at || null,
        email: o.email || '',
        ship: {
          name: sa.name || [sa.first_name, sa.last_name].filter(Boolean).join(' '),
          company: sa.company || '',
          address1: sa.address1 || '',
          address2: sa.address2 || '',
          city: sa.city || '',
          province: sa.province_code || sa.province || '',
          zip: sa.zip || '',
          country: sa.country_code || sa.country || '',
          phone: sa.phone || ''
        },
        multiItem: items.length > 1,
        localOnly: localCount > 0,
        items,
        warnings: orderWarnings
      };
    });
    res.json({ ok: true, count: out.length, orders: out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Print relay (phone → laptop label printer) ────────────────
// The label printer only connects by USB/Bluetooth, so a phone can't reach it. A phone sends
// the label's HTML here; print-station.html, left open on the laptop the printer is plugged
// into, asks for the next job every few seconds and prints it silently. Jobs live in memory
// only (a restart drops anything still queued; they're short-lived) and never touch Airtable.
const PRINT_QUEUED_TTL = 30 * 60 * 1000;   // a label not picked up in 30 min is dropped, not printed hours later
const PRINT_KEEP_MS = 2 * 60 * 60 * 1000;  // finished jobs stay visible this long for the status check
const PRINT_CLAIM_TIMEOUT = 3 * 60 * 1000; // picked up but never reported back → failed (not reprinted, to avoid doubles)
const PRINT_STATION_ONLINE_MS = 45 * 1000;
const PRINT_MAX_HTML = 400 * 1024, PRINT_MAX_QUEUED = 40;
const printJobs = [];
let printStation = { seen: 0, name: '' };
function printTidy() {
  const now = Date.now();
  for (const j of printJobs) {
    if (j.status === 'queued' && now - j.createdAt > PRINT_QUEUED_TTL) { j.status = 'expired'; j.html = ''; j.finishedAt = now; }
    if (j.status === 'printing' && now - j.claimedAt > PRINT_CLAIM_TIMEOUT) { j.status = 'failed'; j.error = 'The print station never confirmed this one.'; j.html = ''; j.finishedAt = now; }
  }
  for (let i = printJobs.length - 1; i >= 0; i--) if (printJobs[i].finishedAt && now - printJobs[i].finishedAt > PRINT_KEEP_MS) printJobs.splice(i, 1);
}
const printStationOnline = () => Date.now() - printStation.seen < PRINT_STATION_ONLINE_MS;
const printJobView = j => ({ id: j.id, title: j.title, status: j.status, error: j.error || '', createdAt: new Date(j.createdAt).toISOString() });
app.get('/print/status', (req, res) => {
  printTidy();
  res.json({ online: printStationOnline(), station: printStation.name, lastSeen: printStation.seen ? new Date(printStation.seen).toISOString() : null, queued: printJobs.filter(j => j.status === 'queued').length });
});
app.post('/print/jobs', (req, res) => {
  printTidy();
  const html = String((req.body && req.body.html) || '');
  const title = String((req.body && req.body.title) || 'Label').slice(0, 80);
  if (!/^\s*<!DOCTYPE html>/i.test(html)) return res.status(400).json({ error: 'Not a label page.' });
  if (html.length > PRINT_MAX_HTML) return res.status(413).json({ error: 'That label is too big to send.' });
  if (printJobs.filter(j => j.status === 'queued').length >= PRINT_MAX_QUEUED) return res.status(429).json({ error: 'Too many labels are already waiting for the laptop printer.' });
  const job = { id: crypto.randomBytes(8).toString('hex'), title, html, status: 'queued', createdAt: Date.now() };
  printJobs.push(job);
  res.json({ ...printJobView(job), stationOnline: printStationOnline() });
});
app.get('/print/jobs/:id', (req, res) => {
  printTidy();
  const job = printJobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'No such print job (the server may have restarted).' });
  res.json({ ...printJobView(job), stationOnline: printStationOnline() });
});
// The print station's heartbeat: every call marks it online and hands it the oldest waiting job.
app.post('/print/next', (req, res) => {
  printTidy();
  printStation = { seen: Date.now(), name: String((req.body && req.body.name) || 'Laptop').slice(0, 60) };
  const job = printJobs.find(j => j.status === 'queued');
  if (!job) return res.json({ job: null });
  job.status = 'printing'; job.claimedAt = Date.now();
  res.json({ job: { id: job.id, title: job.title, html: job.html } });
});
app.post('/print/jobs/:id/done', (req, res) => {
  const job = printJobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'No such print job.' });
  const ok = !!(req.body && req.body.ok);
  job.status = ok ? 'done' : 'failed'; job.error = ok ? '' : String((req.body && req.body.error) || 'Print failed').slice(0, 300);
  job.html = ''; job.finishedAt = Date.now();
  res.json(printJobView(job));
});

// ── Version / health (verify what's actually deployed) ────────
app.get('/version', (req, res) => res.json({ version: '2026-07-03-fixpack9', features: ['create-product idempotent by SKU (returns existing product instead of duplicating on retry/timeout)','drive-move-folder: publish→Published, sold→Sold (idempotent bucket move)','custom metaobjects for collapsed decoration/planter values (Grapevine/Pine/Candle/Lights/Galvanized Steel/Basket)', 'wreath material reuse-by-taxonomy-reference', 'plant-name + season + suitable-space on wreaths', 'inventory-set: @idempotent+changeFromQuantity (2026-04 fix)', 'wreath category fix', 'lighting GID swap fixed', 'resync-attributes(add-only+inventory)', 'plant-material=Artificial', 'care_instructions->custom.care_instructions', 'indoor_outdoor->custom.indoor_outdoor (universal multi-select; wreaths also get native suitable-space)', 'suggested_display->custom.suggested_display (multi-select surface/spot)', 'mark-sale: Sale/Clearance markdown (compare-at strikethrough + Sale/Clearance tag → tag-driven collections), apply/remove', 'webhooks/products-update: mirror Sale/Clearance markdowns made directly in Shopify back into Airtable (change-only reconcile)', 'local-only pieces: LOCAL delivery profile + requires_shipping kept on + auto notice/tag; /apply-local-only backfill; local-only items shown in /orders/open'] }));

// Resolve the tool-owned taxonomy metafield GIDs for a product, category-gated.
// Shared by /create-product (replace) and /resync-attributes (merge) so the value→GID
// wiring lives in one place. Returns per-key GID lists + the set of keys valid for the
// category (color-pattern is universal). Unmapped values are dropped.
function buildToolMetafieldGids(product_category, body){
  const { colors, pattern, plant_name, locations, arrangement, plant_container_type, stem_length, decoration_material, planter_material, celebration_type, lighting_options, shape, season, suitable_space } = body;
  const mapGids = (vals, map) => (Array.isArray(vals) ? vals : (vals ? [vals] : [])).map(v => map[v]).filter(Boolean);
  const colorGids = mapGids(colors, SHOPIFY_COLOR_METAOBJECTS);
  const patternGids = mapGids(pattern, SHOPIFY_PATTERN_METAOBJECTS);
  const perKey = {
    'color-pattern':        colorGids.concat(patternGids),
    'plant-name':           mapGids(plant_name, SHOPIFY_PLANT_METAOBJECTS),
    'suitable-location':    mapGids(locations, SHOPIFY_LOCATION_METAOBJECTS),
    'arrangement':          mapGids(arrangement, SHOPIFY_ARRANGEMENT_METAOBJECTS),
    'plant-container-type': mapGids(plant_container_type, SHOPIFY_CONTAINER_METAOBJECTS),
    'stem-length':          mapGids(stem_length, SHOPIFY_STEM_METAOBJECTS),
    'decoration-material':  mapGids(decoration_material, SHOPIFY_DECORATION_MATERIAL_METAOBJECTS),
    'planter-material':     mapGids(planter_material, SHOPIFY_PLANTER_MATERIAL_METAOBJECTS),
    'celebration-type':     mapGids(celebration_type, SHOPIFY_CELEBRATION_METAOBJECTS),
    'lighting-options':     mapGids(lighting_options, SHOPIFY_LIGHTING_METAOBJECTS),
    'shape':                mapGids(shape, SHOPIFY_SHAPE_METAOBJECTS),
    'season':               mapGids(season, SHOPIFY_SEASON_METAOBJECTS),
    'suitable-space':       mapSuitableSpace(suitable_space)
  };
  const allowed = new Set(['color-pattern'].concat(CATEGORY_METAFIELD_KEYS[product_category] || []));
  return { categoryGid: SHOPIFY_CATEGORY_GIDS[product_category], colorGids, patternGids, perKey, allowed };
}

// ── Create product ────────────────────────────────────────────
// One publish per SKU at a time: two at once (a retry, a second tab) could both miss the
// existing-SKU lookup below and create two products.
const createInFlight = new Set();
app.post('/create-product', async (req, res) => {
  const key = String((req.body && req.body.sku) || '');
  if (key && createInFlight.has(key)) return res.status(409).json({ error: `${key} is already being published. Give it a minute, then check Shopify before trying again.` });
  if (key) createInFlight.add(key);
  try { await createProduct(req, res); } finally { createInFlight.delete(key); }
});
async function createProduct(req, res) {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Not authorized. Visit ' + SERVER_URL + '/auth to complete Shopify OAuth first.' });
  const { title, body_html, sku, price, tags, product_type, collections, ship_weight_lb, item_weight_oz, normal_shipping, dimensions, meta_description, requires_shipping, local_only, images, quantity, product_category, colors, pattern, plant_name, locations, arrangement, plant_container_type, stem_length, decoration_material, planter_material, celebration_type, lighting_options, shape, care_instructions, indoor_outdoor, suggested_display } = req.body;
  if (!title || !sku) return res.status(400).json({ error: 'title and sku are required' });
  // Older clients (listing.html) signal local-only with requires_shipping:false.
  const localOnly = local_only === true || requires_shipping === false;
  // A local-only piece MUST land in the no-rates LOCAL profile. Without it, the only
  // alternatives are a carrier-rate profile (ships nationally) or requires_shipping:false
  // (ships free, anywhere) — both wrong — so refuse the publish instead of listing it badly.
  if (localOnly && !(await getLocalOnlyProfileGid())) {
    return res.status(400).json({ error: `${sku} is local-only, but no LOCAL row is set in the Airtable "Shipping Profile Map" table. Create the "Local only" delivery profile in Shopify (no shipping rates; local pickup/delivery on), add its GID to that table with Tier = LOCAL, then publish again.` });
  }

  // ── Idempotency guard: never create a second product for a SKU that already exists ──
  // Publishing isn't atomic and the client aborts slow requests, so a retry (or a
  // slow-but-successful publish the client treated as a failure) previously created a
  // DUPLICATE product with the same SKU — triggering Shopify's "SKU used by another item"
  // warning. If the SKU is already live, return that product instead of creating another.
  // If Shopify can't be asked (throttled, down), nothing is created: going ahead blind is how
  // duplicates were made. Publishing again a minute later is safe.
  try {
    const lookupData = await shopifyGraphql(
      `query($q:String!){ productVariants(first:10, query:$q){ edges { node { id sku product { legacyResourceId handle featuredImage { url } } } } } }`,
      { q: `sku:${JSON.stringify(String(sku))}` });
    if (lookupData.errors) throw new Error(lookupData.errors.map(e => e.message).join(', '));
    const edges = (lookupData && lookupData.data && lookupData.data.productVariants && lookupData.data.productVariants.edges) || [];
    // Require an EXACT sku match (variant search tokenizes on hyphens, so trust equality only).
    const hit = edges.map(e => e.node).find(n => n && n.sku === sku && n.product);
    if (hit) {
      const p = hit.product;
      console.log(`create-product: SKU ${sku} already exists (product ${p.legacyResourceId}) — returning existing, not duplicating.`);
      // An earlier publish may have stopped before the piece reached the LOCAL profile (a restart,
      // a time-out): put it there now, or take it off sale, so a retry really fixes it.
      let warning = null;
      if (localOnly && !(await assignShippingProfile(sku, hit.id, ship_weight_lb, true))) {
        warning = 'Local-only profile could not be assigned — listing set to DRAFT so it cannot be bought with shipping. Fix the LOCAL row in Shipping Profile Map, then run /apply-local-only and re-activate.';
        await shopifyGraphql(`mutation($product:ProductUpdateInput!){ productUpdate(product:$product){ userErrors { message } } }`, { product: { id: `gid://shopify/Product/${p.legacyResourceId}`, status: 'DRAFT' } }).catch(e => console.warn('local-only draft fallback failed:', e.message));
      }
      return res.json({
        ...(warning ? { warning } : {}),
        success: true,
        already_existed: true,
        product_id: Number(p.legacyResourceId),
        handle: p.handle,
        shopify_url: `https://eternalbloomsbypatti.com/products/${p.handle}`,
        admin_url: `https://admin.shopify.com/store/zdzva0-tj/products/${p.legacyResourceId}`,
        hero_image_url: p.featuredImage ? p.featuredImage.url : null,
        note: 'A product with this SKU already exists — returned it instead of creating a duplicate. Use Re-sync to update its attributes.'
      });
    }
  } catch (e) {
    console.warn('create-product SKU lookup failed, nothing created:', e.message);
    return res.status(502).json({ error: `Couldn't check Shopify for an existing ${sku} (${e.message}), so nothing was published. Try again in a minute.` });
  }

  // Inventory quantity — default to 1 (one-of-a-kind) when unset; clamp to a non-negative integer.
  const qty = (quantity != null && quantity !== '' && Number.isFinite(Number(quantity))) ? Math.max(0, Math.round(Number(quantity))) : 1;
  const variant = { sku, price: price || '0.00', inventory_management: 'shopify', inventory_policy: 'deny', fulfillment_service: 'manual', requires_shipping: true };
  // Weight is a SYNTHETIC shipping-tier key, NOT a physical weight. It carries the Airtable
  // "Shopify Ship Weight (lb)" formula (field fldQvj1c5tZBVDRAe) — always one of 5 / 15 / 28 / 45 lb —
  // which snaps each piece to the mid-band weight of its flat-rate shipping tier. The tier is
  // derived upstream from Effective Net Charge (wreaths tie out box → UPS rate → charge → tier).
  // Shopify flat-rate shipping can only condition on order weight, so we encode the tier here.
  // Blank means the piece has no shipping estimate yet — DON'T write a weight (leave Shopify's
  // default untouched) and warn with the SKU; the piece shouldn't go live until it's fixed.
  if (ship_weight_lb != null && ship_weight_lb !== '' && Number.isFinite(Number(ship_weight_lb))) {
    variant.weight = Number(ship_weight_lb);
    variant.weight_unit = 'lb';
  } else {
    console.warn(`create-product: SKU ${sku} has no Shopify Ship Weight (lb) — variant weight left unset (piece needs a shipping estimate before it goes live).`);
  }
  // Local-only notice is added here (not left to the description writer) so it can't be skipped.
  let fullDescription = localOnly ? withLocalOnlyNotice(body_html) : (body_html || '');
  if (dimensions) {
    fullDescription += '<p><strong>Dimensions:</strong> ' + dimensions + '</p>';
    fullDescription += '<p><em>Product dimensions are measured from tip to tip of leaves or flowers.</em></p>';
  }
  fullDescription = withItemNumber(fullDescription, sku); // always last
  const productPayload = {
    product: {
      title, body_html: fullDescription, vendor: 'Eternal Blooms Designs', product_type: product_type || '', tags: localOnly ? withLocalOnlyTag(tags) : (tags || ''),
      variants: [variant],
      // Local-only pieces start as drafts and go live only once they're in the LOCAL profile:
      // created live, a publish cut off before that step left them shipping nationwide (#1002).
      ...(localOnly ? { status: 'draft' } : {}),
      images: (images || []).map((img, i) => ({ attachment: img.data, filename: img.filename, position: i + 1, alt: mediaAlt(title, 'IMAGE', i) }))
    }
  };
  if (meta_description) productPayload.product.metafields_global_description_tag = meta_description;
  try {
    const r = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products.json`, {
      method: 'POST',
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(productPayload)
    });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: data.errors || 'Shopify error' });
    const productId = data.product.id;
    const inventoryItemId = data.product.variants[0].inventory_item_id;
    const variantRestId = data.product.variants[0].id;
    const locRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/locations.json`, { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
    const locData = await locRes.json();
    const locationId = locData.locations && locData.locations[0] && locData.locations[0].id;
    if (locationId) {
      // Connect the inventory item to the location first. set.json fails on an
      // unconnected item, which is why new products were landing at 0 available.
      // An already-connected item returns 422 — safe to ignore.
      await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/inventory_levels/connect.json`, {
        method: 'POST',
        headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ location_id: locationId, inventory_item_id: inventoryItemId })
      }).catch(() => {});
      // Set available quantity via GraphQL — REST inventory_levels/set.json is
      // deprecated in 2026-04 and silently no-ops, leaving products at 0. The
      // connect above ensures the level exists at the location.
      // 2026-04 made TWO breaking changes to inventorySetQuantities (both required,
      // both were missing — which is why inventory kept landing at 0 even after #28
      // removed ignoreCompareQuantity):
      //   1. The @idempotent(key:…) directive is now MANDATORY (idempotency key).
      //   2. Each quantity must carry `changeFromQuantity`; it isn't flagged required
      //      in the schema but the mutation errors at RUNTIME without it. Pass null to
      //      opt out of the compare-and-swap check (correct here — we're the source of
      //      truth for a brand-new product).
      try {
        const invMutation = `mutation invSet($input:InventorySetQuantitiesInput!,$idem:String!){inventorySetQuantities(input:$input)@idempotent(key:$idem){userErrors{code field message}}}`;
        const invInput = {
          name: 'available', reason: 'correction',
          quantities: [{ inventoryItemId: `gid://shopify/InventoryItem/${inventoryItemId}`, locationId: `gid://shopify/Location/${locationId}`, quantity: qty, changeFromQuantity: null }]
        };
        const invData = await shopifyGraphql(invMutation, { input: invInput, idem: crypto.randomUUID() });
        if (invData?.errors) console.warn('Inventory set GraphQL error:', JSON.stringify(invData.errors));
        const invErrs = invData?.data?.inventorySetQuantities?.userErrors || [];
        if (invErrs.length) console.warn('Inventory set failed:', invErrs.map(e => e.message).join(', '));
        if (!invData?.errors && !invErrs.length) console.log('Inventory set ok:', sku, '→', qty);
      } catch (invErr) { console.warn('Inventory set error (non-fatal):', invErr.message); }
    }
    // Assign the variant to its weight-tier delivery profile so multi-box carts price
    // additively (rates from different profiles SUM at checkout). Non-fatal + idempotent;
    // local-only pieces go to the no-rates LOCAL profile (pickup / local delivery only).
    const profileOk = await assignShippingProfile(sku, `gid://shopify/ProductVariant/${variantRestId}`, ship_weight_lb, localOnly);
    // The variant was created with the tier key as its weight. Swap in the real packed weight
    // (what Pirate Ship imports for the label) ONLY once it's in a tier or Local only profile:
    // those ignore weight. If the assignment failed it's on General, which still prices by
    // weight, so it keeps the tier key and checkout charges the right amount.
    let packedWeight = null;
    if (profileOk) {
      const lb = packedWeightLb(item_weight_oz, normal_shipping);
      if (lb == null) console.warn(`packed weight: ${sku} has no Item weight (oz) in Airtable — tier weight kept`);
      else if (await setVariantWeightLb(`gid://shopify/Product/${productId}`, `gid://shopify/ProductVariant/${variantRestId}`, lb, sku)) packedWeight = lb;
    }
    // A local-only piece that missed the LOCAL profile would sit on General and quote carrier
    // rates nationwide — pull it back to draft so it can't sell until it's fixed.
    let localOnlyWarning = null;
    if (localOnly && !profileOk) {
      localOnlyWarning = 'Local-only profile could not be assigned — listing left as a DRAFT so it cannot be bought with shipping. Fix the LOCAL row in Shipping Profile Map, then run /apply-local-only and re-activate.';
      console.warn(`create-product: ${sku} ${localOnlyWarning}`);
    } else if (localOnly) {
      try {
        const act = await shopifyGraphql(`mutation($product:ProductUpdateInput!){ productUpdate(product:$product){ userErrors { message } } }`, { product: { id: `gid://shopify/Product/${productId}`, status: 'ACTIVE' } });
        const errs = (act.errors || []).concat(act?.data?.productUpdate?.userErrors || []);
        if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
      } catch (e) {
        localOnlyWarning = `It's in the Local only profile but couldn't be made live (${e.message}) — it's a draft; set it to Active in Shopify.`;
        console.warn(`create-product: ${sku} ${localOnlyWarning}`);
      }
    }
    // Google & YouTube, Facebook & Instagram and Shop — shippable pieces only.
    const salesChannels = localOnly ? 'skipped (local-only)' : await setExtraSalesChannels(`gid://shopify/Product/${productId}`, sku, true);
    // Set the Shopify standard product category (taxonomy) AND the native
    // "Color" attribute (shopify.color-pattern) — REST can set neither, so use a
    // productUpdate GraphQL mutation. Category is skipped for Add-ons (no mapping).
    // Colors map to color-pattern metaobjects (exact EB shade label + nearest
    // standard-color taxonomy ref); unknown color names are dropped. Non-fatal.
    // Resolve tool-owned taxonomy GIDs (category-gated) via the shared builder, then
    // REPLACE each valid metafield's value (new product → nothing to merge with).
    const { categoryGid, colorGids, patternGids, perKey, allowed } = buildToolMetafieldGids(product_category, req.body);
    const mf = [];
    for (const key of Object.keys(perKey)) {
      if (allowed.has(key) && perKey[key].length) mf.push({ namespace: 'shopify', key, type: 'list.metaobject_reference', value: JSON.stringify(perKey[key]) });
    }
    if (categoryGid || mf.length) {
      try {
        const productInput = { id: `gid://shopify/Product/${productId}` };
        if (categoryGid) productInput.category = categoryGid;
        if (mf.length) productInput.metafields = mf;
        const upMutation = `mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){product{id category{id name}}userErrors{field message}}}`;
        const upData = await shopifyGraphql(upMutation, { product: productInput });
        const upErrors = gqlErrors(upData, 'productUpdate');
        if (upErrors.length) console.warn('Category/metafield update userErrors:', upErrors.map(e => e.message).join(', '));
        else console.log('Metafields set:', sku, '→', mf.map(m => m.key).join(', ') || '(none)', categoryGid ? '+ category' : '');
      } catch (upErr) { console.warn('Category/metafield update failed (non-fatal):', upErr.message); }
    }
    // Plant material is always "Artificial" for every categorised product (skip
    // Add-ons, which have no category). Separate productUpdate + own try/catch so a
    // category that doesn't accept this attribute can't drop the metafields above.
    if (categoryGid) {
      try {
        const pmMutation = `mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{field message}}}`;
        const pmData = await shopifyGraphql(pmMutation, { product: { id: `gid://shopify/Product/${productId}`, metafields: [{ namespace: 'shopify', key: 'plant-material', type: 'list.metaobject_reference', value: JSON.stringify([SHOPIFY_PLANT_MATERIAL_ARTIFICIAL]) }] } });
        const pmErrs = pmData?.data?.productUpdate?.userErrors || [];
        if (pmErrs.length) console.warn('plant-material (Artificial) not set:', pmErrs.map(e => e.message).join(', '));
        else console.log('plant-material set: Artificial →', sku);
      } catch (pmErr) { console.warn('plant-material update failed (non-fatal):', pmErr.message); }
    }
    // Wreaths: set shopify.material = Synthetic + the chosen Decoration/Planter materials
    // crosswalked to Material metaobjects (Wreaths has no decoration/planter attributes).
    // Own update (Material is a Wreaths attribute; not valid for AFP, so gate + isolate it).
    if (product_category === 'Wreaths') {
      try {
        const matGids = await resolveWreathMaterialGids(req.body);
        const matMutation = `mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{field message}}}`;
        const matData = await shopifyGraphql(matMutation, { product: { id: `gid://shopify/Product/${productId}`, metafields: [{ namespace: 'shopify', key: 'material', type: 'list.metaobject_reference', value: JSON.stringify(matGids) }] } });
        const matErrs = matData?.data?.productUpdate?.userErrors || [];
        if (matErrs.length) console.warn('material not set:', matErrs.map(e => e.message).join(', '));
        else console.log('material set:', sku, '→', matGids.length, 'value(s)');
      } catch (matErr) { console.warn('material update failed (non-fatal):', matErr.message); }
    }
    // Care instructions → custom.care_instructions (list.single_line_text_field). Tool-owned
    // free-from-Airtable text list; own update + try/catch so it can't drop the rest. Non-fatal.
    {
      const careList = (Array.isArray(care_instructions) ? care_instructions : (care_instructions ? [care_instructions] : [])).filter(Boolean);
      if (careList.length) {
        try {
          const ciData = await shopifyGraphql(`mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{field message}}}`, { product: { id: `gid://shopify/Product/${productId}`, metafields: [{ namespace: 'custom', key: 'care_instructions', type: 'list.single_line_text_field', value: JSON.stringify(careList) }] } });
          const ciErrs = ciData?.data?.productUpdate?.userErrors || [];
          if (ciErrs.length) console.warn('care_instructions not set:', ciErrs.map(e => e.message).join(', '));
          else console.log('care_instructions set:', sku, '→', careList.length, 'item(s)');
        } catch (ciErr) { console.warn('care_instructions update failed (non-fatal):', ciErr.message); }
      }
    }
    // Indoor/Outdoor → custom.indoor_outdoor (multi-select). Universal across categories
    // (wreaths also get native shopify.suitable-space). Own update + try/catch; non-fatal.
    {
      const ioList = mapIndoorOutdoorList(indoor_outdoor);
      if (ioList.length) {
        try {
          const ioData = await shopifyGraphql(`mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{field message}}}`, { product: { id: `gid://shopify/Product/${productId}`, metafields: [{ namespace: 'custom', key: 'indoor_outdoor', type: 'list.single_line_text_field', value: JSON.stringify(ioList) }] } });
          const ioErrs = ioData?.data?.productUpdate?.userErrors || [];
          if (ioErrs.length) console.warn('indoor_outdoor not set:', ioErrs.map(e => e.message).join(', '));
          else console.log('indoor_outdoor set:', sku, '→', ioList.join('+'));
        } catch (ioErr) { console.warn('indoor_outdoor update failed (non-fatal):', ioErr.message); }
      }
    }
    // Suggested display → custom.suggested_display (multi-select). Tool-owned list; own
    // update + try/catch; non-fatal.
    {
      const sdList = (Array.isArray(suggested_display) ? suggested_display : (suggested_display ? [suggested_display] : [])).filter(Boolean);
      if (sdList.length) {
        try {
          const sdData = await shopifyGraphql(`mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{field message}}}`, { product: { id: `gid://shopify/Product/${productId}`, metafields: [{ namespace: 'custom', key: 'suggested_display', type: 'list.single_line_text_field', value: JSON.stringify(sdList) }] } });
          const sdErrs = sdData?.data?.productUpdate?.userErrors || [];
          if (sdErrs.length) console.warn('suggested_display not set:', sdErrs.map(e => e.message).join(', '));
          else console.log('suggested_display set:', sku, '→', sdList.length, 'item(s)');
        } catch (sdErr) { console.warn('suggested_display update failed (non-fatal):', sdErr.message); }
      }
    }
    const collectionHandles = Array.isArray(collections) ? collections : [];
    const collectionResults = [];
    for (const handle of collectionHandles) {
      try {
        const collectionId = await getCollectionId(handle);
        if (!collectionId) { collectionResults.push({ handle, status: 'not found' }); continue; }
        const collectRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/collects.json`, {
          method: 'POST',
          headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ collect: { product_id: productId, collection_id: collectionId } })
        });
        const collectData = await collectRes.json();
        collectionResults.push({ handle, status: collectRes.ok ? 'assigned' : 'error', detail: collectData.errors });
      } catch(e) { collectionResults.push({ handle, status: 'error', detail: e.message }); }
    }
    const productUrl = `https://eternalbloomsbypatti.com/products/${data.product.handle}`;
    const heroImageUrl = data.product.images && data.product.images.length > 0 ? data.product.images[0].src : null;
    const metafieldsSet = mf.reduce((acc, m) => { acc[m.key] = JSON.parse(m.value).length; return acc; }, {});
    res.json({ success: true, product_id: productId, handle: data.product.handle, shopify_url: productUrl, admin_url: `https://admin.shopify.com/store/zdzva0-tj/products/${productId}`, hero_image_url: heroImageUrl, collections_assigned: collectionResults, quantity: qty, category: (categoryGid ? product_category : null), colors_set: colorGids.length, pattern_set: patternGids.length, metafields_set: metafieldsSet, local_only: localOnly, sales_channels: salesChannels, packed_weight_lb: packedWeight, ...(localOnlyWarning ? { warning: localOnlyWarning } : {}) });
  } catch(e) { res.status(500).json({ error: e.message }); }
}

// ── Re-sync attributes & inventory to an EXISTING product ─────
// Re-applies tool-owned structured data to an already-published product (matched by
// SKU) WITHOUT recreating it. ADD-ONLY/merge for taxonomy metafields: unions the tool's
// GIDs with whatever is already on the product, so values added in Shopify are KEPT and
// nothing is removed. Resets inventory to the tool Quantity (revisit once Airtable is a
// bidirectional source of truth). NEVER touches title/body/images/price/tags.
app.post('/resync-attributes', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Not authorized — visit /auth' });
  const { sku, quantity, product_category, care_instructions, indoor_outdoor, suggested_display } = req.body;
  if (!sku) return res.status(400).json({ error: 'sku required' });
  try {
    // 1. Find product + variant + current shopify-namespace metafields by SKU
    // Exact SKU only: variant search splits on hyphens, so the first hit can be another piece.
    const lookup = await shopifyGraphql(`query($q:String!){productVariants(first:10,query:$q){edges{node{id sku inventoryItem{id} product{id metafields(first:50,namespace:"shopify"){edges{node{key value}}}}}}}}`, { q: `sku:${JSON.stringify(String(sku))}` });
    if (lookup.errors) return res.status(502).json({ error: 'Shopify lookup failed: ' + JSON.stringify(lookup.errors).slice(0, 300) });
    const node = (lookup?.data?.productVariants?.edges || []).map(e => e.node).find(n => n && n.sku === String(sku));
    if (!node) return res.status(404).json({ error: 'No Shopify product found for SKU ' + sku });
    const productId = node.product.id;                 // already a GID
    const inventoryItemId = node.inventoryItem && node.inventoryItem.id;
    const current = {};
    (node.product.metafields && node.product.metafields.edges || []).forEach(e => { current[e.node.key] = e.node.value; });
    const curList = (key) => { try { return current[key] ? JSON.parse(current[key]) : []; } catch(_) { return []; } };

    // 2. Build tool GIDs (category-gated) and MERGE (union) with current — never remove
    const { categoryGid, perKey, allowed } = buildToolMetafieldGids(product_category, req.body);
    const mf = [];
    const added = {};
    const unionInto = (key, toolGids) => {
      const union = curList(key).slice();
      let n = 0;
      toolGids.forEach(g => { if (!union.includes(g)) { union.push(g); n++; } });
      if (n > 0) { mf.push({ namespace: 'shopify', key, type: 'list.metaobject_reference', value: JSON.stringify(union) }); added[key] = n; }
    };
    for (const key of Object.keys(perKey)) { if (allowed.has(key) && perKey[key].length) unionInto(key, perKey[key]); }
    // Auto-rules (also add-only): plant-material=Artificial on any category; for Wreaths,
    // material = Synthetic + the chosen Decoration/Planter materials (crosswalked).
    if (categoryGid) unionInto('plant-material', [SHOPIFY_PLANT_MATERIAL_ARTIFICIAL]);
    if (product_category === 'Wreaths') unionInto('material', await resolveWreathMaterialGids(req.body));

    // 3. Apply category + merged metafields (one productUpdate; add-only so safe)
    let mfErrors = [];
    if (categoryGid || mf.length) {
      const productInput = { id: productId };
      if (categoryGid) productInput.category = categoryGid;
      if (mf.length) productInput.metafields = mf;
      const upData = await shopifyGraphql(`mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{field message}}}`, { product: productInput });
      mfErrors = gqlErrors(upData, 'productUpdate');
      if (mfErrors.length) console.warn('Resync metafield userErrors:', mfErrors.map(e => e.message).join(', '));
      else console.log('Resync metafields:', sku, '→ added', JSON.stringify(added));
    }

    // 3b. Care instructions → custom.care_instructions (tool-owned; whole-value replace). Own update.
    const careList = (Array.isArray(care_instructions) ? care_instructions : (care_instructions ? [care_instructions] : [])).filter(Boolean);
    if (careList.length) {
      try {
        await shopifyGraphql(`mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{message}}}`, { product: { id: productId, metafields: [{ namespace: 'custom', key: 'care_instructions', type: 'list.single_line_text_field', value: JSON.stringify(careList) }] } });
      } catch (ciErr) { console.warn('Resync care_instructions failed (non-fatal):', ciErr.message); }
    }

    // 3c. Indoor/Outdoor → custom.indoor_outdoor (tool-owned multi-select; whole-value replace).
    const ioList = mapIndoorOutdoorList(indoor_outdoor);
    if (ioList.length) {
      try {
        await shopifyGraphql(`mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{message}}}`, { product: { id: productId, metafields: [{ namespace: 'custom', key: 'indoor_outdoor', type: 'list.single_line_text_field', value: JSON.stringify(ioList) }] } });
      } catch (ioErr) { console.warn('Resync indoor_outdoor failed (non-fatal):', ioErr.message); }
    }

    // 3d. Suggested display → custom.suggested_display (tool-owned multi-select; whole-value replace).
    const sdList = (Array.isArray(suggested_display) ? suggested_display : (suggested_display ? [suggested_display] : [])).filter(Boolean);
    if (sdList.length) {
      try {
        await shopifyGraphql(`mutation productUpdate($product:ProductUpdateInput!){productUpdate(product:$product){userErrors{message}}}`, { product: { id: productId, metafields: [{ namespace: 'custom', key: 'suggested_display', type: 'list.single_line_text_field', value: JSON.stringify(sdList) }] } });
      } catch (sdErr) { console.warn('Resync suggested_display failed (non-fatal):', sdErr.message); }
    }

    // 4. Reset inventory to the tool Quantity (default 1). Decided behaviour for now.
    let inventory = null;
    const qty = (quantity != null && quantity !== '' && Number.isFinite(Number(quantity))) ? Math.max(0, Math.round(Number(quantity))) : 1;
    if (inventoryItemId) {
      const locRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/locations.json`, { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
      const locData = await locRes.json();
      const locationId = locData.locations && locData.locations[0] && locData.locations[0].id;
      if (locationId) {
        // 2026-04: @idempotent directive + per-quantity changeFromQuantity both required (see /create-product note).
        const invData = await shopifyGraphql(`mutation invSet($input:InventorySetQuantitiesInput!,$idem:String!){inventorySetQuantities(input:$input)@idempotent(key:$idem){userErrors{message}}}`, { input: { name: 'available', reason: 'correction', quantities: [{ inventoryItemId, locationId: `gid://shopify/Location/${locationId}`, quantity: qty, changeFromQuantity: null }] }, idem: crypto.randomUUID() });
        const invErrs = gqlErrors(invData, 'inventorySetQuantities');
        inventory = invErrs.length ? ('error: ' + invErrs.map(e => e.message).join(', ')) : qty;
      }
    }
    res.json({ success: mfErrors.length === 0, product_id: String(productId).split('/').pop(), added, inventory, note: 'Add-only: existing Shopify values kept; title/description/images/price untouched.' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Drive: list video files in a specific folder ─────────────
app.get('/drive-folder-videos', async (req, res) => {
  const { folderId } = req.query;
  if (!folderId) return res.status(400).json({ error: 'folderId required' });
  try {
    const query = `'${folderId}' in parents and mimeType contains 'video/' and trashed = false`;
    let files = [], pageToken = null;
    do {
      let url = '/files?pageSize=50&q=' + encodeURIComponent(query)
        + '&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime)&orderBy=modifiedTime desc';
      if (pageToken) url += '&pageToken=' + pageToken;
      const data = await driveRequest(url);
      files = files.concat(data.files || []);
      pageToken = data.nextPageToken || null;
    } while (pageToken);
    res.json({ files, total: files.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Shopify: add video to product — staged upload pipeline ────
// Flow: Drive (authenticated download) → Shopify GCS staged slot
// (multipart POST) → productCreateMedia(resourceUrl).
// NOTE: httpMethod must be POST for video — GCS signed URLs for
// video use form-field auth (x-goog-signature, policy, etc.) that
// only works as multipart POST.  PUT triggers MissingSecurityHeader
// because the signed URL is not a V4 query-param signed URL.
app.post('/shopify-add-video', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized — visit /auth' });
  const { productId, fileId, fileName, position } = req.body;
  if (!productId || !fileId) return res.status(400).json({ error: 'productId and fileId required' });
  try {
    const token = await getValidGoogleToken();

    // 1. Get file metadata (size + MIME type) — required by stagedUploadsCreate
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?fields=size,mimeType,name`,
      { headers: { 'Authorization': 'Bearer ' + token } }
    );
    if (!metaRes.ok) throw new Error('Drive metadata fetch failed: ' + metaRes.status);
    const meta = await metaRes.json();
    const fileSize = meta.size;
    const mimeType = meta.mimeType || 'video/quicktime';
    const name     = fileName || meta.name || 'product-video.mov';
    if (!fileSize) throw new Error('Could not determine file size from Drive');

    // 2. Ask Shopify for a GCS staged upload slot (POST = multipart form upload)
    const stageMutation = `mutation stagedUploadsCreate($input:[StagedUploadInput!]!){stagedUploadsCreate(input:$input){stagedTargets{url resourceUrl parameters{name value}}userErrors{field message}}}`;
    const stageRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: stageMutation, variables: {
        input: [{ filename: name, mimeType, resource: 'VIDEO', fileSize: String(fileSize), httpMethod: 'POST' }]
      }})
    });
    const stageData = await stageRes.json();
    const stageErrors = stageData?.data?.stagedUploadsCreate?.userErrors || [];
    if (stageErrors.length) throw new Error('Staged upload error: ' + stageErrors.map(e=>e.message).join(', '));
    const target = stageData?.data?.stagedUploadsCreate?.stagedTargets?.[0];
    if (!target?.url || !target?.resourceUrl) throw new Error('No staged upload target returned from Shopify');

    // 3. Open the Drive download as a stream (server auth token, no public sharing).
    //    videoRes.body is a Node Readable — bytes are never buffered into memory.
    const videoRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
      { headers: { 'Authorization': 'Bearer ' + token }, timeout: FETCH_VIDEO_TIMEOUT_MS }
    );
    if (!videoRes.ok) throw new Error('Drive video download failed: ' + videoRes.status);

    // 4. Stream straight into the GCS multipart POST — parameters MUST come before
    //    the file field. knownLength (from Drive metadata) lets form-data set a correct
    //    Content-Length without measuring bytes, so peak memory stays flat regardless
    //    of video size. form.submit() pipes the Drive stream directly to GCS.
    const form = new FormData();
    for (const p of (target.parameters || [])) { form.append(p.name, p.value); }
    form.append('file', videoRes.body, { knownLength: Number(fileSize), contentType: mimeType, filename: name });

    await new Promise((resolve, reject) => {
      form.submit(target.url, (err, uploadRes) => {
        if (err) return reject(err);
        const status = uploadRes.statusCode;
        let errText = '';
        uploadRes.on('data', c => { if (status >= 300 && errText.length < 300) errText += c.toString(); });
        uploadRes.on('end', () => {
          if (status < 200 || status >= 300) {
            return reject(new Error(`GCS upload failed (${status}): ${errText.slice(0, 300)}`));
          }
          resolve();
        });
        uploadRes.on('error', reject);
      });
    });

    // 5. Attach the confirmed GCS resource to the Shopify product
    const gidProductId = String(productId).startsWith('gid://') ? String(productId) : `gid://shopify/Product/${productId}`;
    // Alt text from the product title, not the phone's file name ("IMG_0609.MOV").
    let videoAlt = '';
    try {
      const pt = await shopifyGraphql(`query($id:ID!){ product(id:$id){ title } }`, { id: gidProductId });
      videoAlt = mediaAlt(pt?.data?.product?.title, 'VIDEO');
    } catch (e) { console.warn('shopify-add-video: title lookup for alt text failed:', e.message); }
    const mediaMutation = `mutation productCreateMedia($media:[CreateMediaInput!]!,$productId:ID!){productCreateMedia(media:$media,productId:$productId){media{id alt mediaContentType status}mediaUserErrors{field message}}}`;
    const mediaRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: mediaMutation, variables: {
        productId: gidProductId,
        media: [{ originalSource: target.resourceUrl, alt: videoAlt, mediaContentType: 'VIDEO' }]
      }})
    });
    const mediaData = await mediaRes.json();
    const mediaErrors = mediaData?.data?.productCreateMedia?.mediaUserErrors || [];
    if (mediaErrors.length) throw new Error(mediaErrors.map(e=>e.message).join(', '));
    const createdMedia = mediaData?.data?.productCreateMedia?.media || [];

    // 6. Optionally move the video right after the hero image (media position 1,
    //    0-indexed). Non-fatal: a reorder failure still leaves the video attached
    //    at the end, so we never fail the request over it.
    let reordered = false;
    const videoMediaId = createdMedia[0]?.id;
    if (position === 'after_hero' && videoMediaId) {
      try {
        const reorderMutation = `mutation productReorderMedia($id:ID!,$moves:[MoveInput!]!){productReorderMedia(id:$id,moves:$moves){mediaUserErrors{field message}}}`;
        const reorderRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
          method: 'POST',
          headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: reorderMutation, variables: {
            id: gidProductId,
            moves: [{ id: videoMediaId, newPosition: '1' }]
          }})
        });
        const reorderData = await reorderRes.json();
        const reorderErrors = reorderData?.data?.productReorderMedia?.mediaUserErrors || [];
        if (reorderErrors.length) console.warn('Video reorder skipped:', reorderErrors.map(e=>e.message).join(', '));
        else reordered = true;
      } catch(reErr) { console.warn('Video reorder failed (non-fatal):', reErr.message); }
    }

    console.log(`Video uploaded: ${name} (${Math.round(Number(fileSize)/1024/1024)}MB) → product ${productId}${reordered ? ' (positioned after hero)' : ''}`);
    res.json({ success: true, media: createdMedia, reordered });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Drive: list subfolders with modifiedTime (ranked folder picker) ──
// Replaces the bare folder list with extra metadata for scoring.
app.get('/drive-list-subfolders-ranked', async (req, res) => {
  const { parentId } = req.query;
  if (!parentId) return res.status(400).json({ error: 'parentId required' });
  try {
    const query = `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    let folders = [], pageToken = null;
    do {
      let url = '/files?pageSize=100&q=' + encodeURIComponent(query)
        + '&fields=nextPageToken,files(id,name,modifiedTime)&orderBy=name';
      if (pageToken) url += '&pageToken=' + pageToken;
      const data = await driveRequest(url);
      folders = folders.concat(data.files || []);
      pageToken = data.nextPageToken || null;
    } while (pageToken);
    res.json({ folders, total: folders.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── One-time recovery: backfill Listing Meta Description from Shopify ────────
// Fetches every listed Airtable record, looks up its Shopify product, pulls the
// saved SEO meta description, and writes it to the new Airtable field.
// Safe to run multiple times — skips any record that already has the field set.
app.post('/recovery/backfill-meta', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized — visit /auth first' });
  try {
    // 1 ── Pull all Airtable inventory records (paginated)
    let atRecords = [], offset = null;
    do {
      let path = `${AT_INVENTORY_TBL}?pageSize=100`;
      if (offset) path += '&offset=' + encodeURIComponent(offset);
      const page = await airtableReq(path);
      atRecords = atRecords.concat(page.records || []);
      offset = page.offset || null;
    } while (offset);

    // 2 ── Filter to listed pieces that have a Shopify URL
    const listed = atRecords.filter(r =>
      r.fields['Status'] === 'Listed' && r.fields['Shopify URL']
    );

    const results = [];

    for (const record of listed) {
      const f      = record.fields;
      const ebRaw  = f['EB Number'] || '';
      const eb     = (ebRaw.match(/^(EB-\d{2}[A-Z]{2}-[A-Z]{2,3}-\d{3})/i) || [])[1] || ebRaw;
      const url    = f['Shopify URL'] || '';

      // Skip if already has a value
      if (f['Listing Meta Description']) {
        results.push({ eb, status: 'skipped', reason: 'already set' });
        continue;
      }

      // Extract product handle from Shopify storefront URL
      const handleMatch = url.match(/\/products\/([^/?#]+)/);
      if (!handleMatch) {
        results.push({ eb, status: 'error', reason: 'could not parse URL: ' + url });
        continue;
      }
      const handle = handleMatch[1];

      try {
        // Look up product ID by handle
        const prodRes  = await fetch(
          `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products.json?handle=${encodeURIComponent(handle)}&fields=id`,
          { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } }
        );
        const prodData = await prodRes.json();
        const productId = prodData.products && prodData.products[0] && prodData.products[0].id;

        if (!productId) {
          results.push({ eb, status: 'not-found', reason: 'no Shopify product for handle: ' + handle });
          continue;
        }

        // Fetch the global description_tag metafield
        const mfRes  = await fetch(
          `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/metafields.json?namespace=global&key=description_tag`,
          { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } }
        );
        const mfData = await mfRes.json();
        const meta   = mfData.metafields && mfData.metafields[0] && mfData.metafields[0].value;

        if (!meta) {
          results.push({ eb, status: 'no-meta', reason: 'product found but no SEO meta stored' });
          continue;
        }

        // Write back to Airtable
        await airtableReq(`${AT_INVENTORY_TBL}/${record.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ fields: { 'Listing Meta Description': meta } })
        });

        results.push({ eb, status: 'updated', meta });

        // Polite pause — avoids hitting Shopify rate limits
        await new Promise(r => setTimeout(r, 250));

      } catch(e) {
        results.push({ eb, status: 'error', reason: e.message });
      }
    }

    const counts = {
      total:    listed.length,
      updated:  results.filter(r => r.status === 'updated').length,
      skipped:  results.filter(r => r.status === 'skipped').length,
      no_meta:  results.filter(r => r.status === 'no-meta').length,
      not_found:results.filter(r => r.status === 'not-found').length,
      errors:   results.filter(r => r.status === 'error').length,
    };
    res.json({ success: true, ...counts, results });

  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Shopify: get numeric product ID from handle (for video add on already-listed pieces) ──
app.get('/shopify-product-id', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized' });
  const { handle } = req.query;
  if (!handle) return res.status(400).json({ error: 'handle required' });
  try {
    const r = await fetch(
      `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products.json?handle=${encodeURIComponent(handle)}&fields=id`,
      { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } }
    );
    const d = await r.json();
    const productId = d.products && d.products[0] && d.products[0].id;
    if (!productId) return res.status(404).json({ error: 'Product not found: ' + handle });
    res.json({ productId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Shopify: update SEO meta description on existing product ─────────────────
// Writes to both Airtable and the Shopify product metafield in one call.
app.post('/shopify-update-meta', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized — visit /auth' });
  const { productHandle, airtableRecordId, metaDescription } = req.body;
  if (!productHandle || !metaDescription) return res.status(400).json({ error: 'productHandle and metaDescription required' });
  try {
    // Resolve product ID from handle
    const prodRes = await fetch(
      `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products.json?handle=${encodeURIComponent(productHandle)}&fields=id`,
      { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } }
    );
    const prodData = await prodRes.json();
    const productId = prodData.products && prodData.products[0] && prodData.products[0].id;
    if (!productId) return res.status(404).json({ error: 'Product not found: ' + productHandle });

    // Check for existing description_tag metafield
    const mfRes = await fetch(
      `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/metafields.json?namespace=global&key=description_tag`,
      { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } }
    );
    const mfData = await mfRes.json();
    const existing = mfData.metafields && mfData.metafields[0];

    let shopifyRes;
    if (existing) {
      shopifyRes = await fetch(
        `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/metafields/${existing.id}.json`,
        { method: 'PUT', headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ metafield: { id: existing.id, value: metaDescription } }) }
      );
    } else {
      shopifyRes = await fetch(
        `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/metafields.json`,
        { method: 'POST', headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ metafield: { namespace: 'global', key: 'description_tag', value: metaDescription, type: 'single_line_text_field' } }) }
      );
    }
    const shopifyResult = await shopifyRes.json();
    if (!shopifyRes.ok) return res.status(shopifyRes.status).json({ error: shopifyResult.errors || 'Shopify metafield error' });

    // Write to Airtable if record ID provided
    if (airtableRecordId) {
      await airtableReq(`${AT_INVENTORY_TBL}/${airtableRecordId}`, {
        method: 'PATCH',
        body: JSON.stringify({ fields: { 'Listing Meta Description': metaDescription } })
      });
    }
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Recovery: generate proper SEO metas for all listed pieces ─────────────────
// For each listed Airtable record: fetches the Shopify title + description,
// generates a 140-160 char SEO meta via AI, writes to Airtable and Shopify.
app.post('/recovery/generate-and-set-seo', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized' });
  if (!ANTHROPIC_API_KEY)  return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
  try {
    // Pull all Airtable inventory records
    let atRecords = [], offset = null;
    do {
      let path = `${AT_INVENTORY_TBL}?pageSize=100`;
      if (offset) path += '&offset=' + encodeURIComponent(offset);
      const page = await airtableReq(path);
      atRecords = atRecords.concat(page.records || []);
      offset = page.offset || null;
    } while (offset);

    const listed = atRecords.filter(r => r.fields['Status'] === 'Listed' && r.fields['Shopify URL']);
    const results = [];

    for (const record of listed) {
      const f   = record.fields;
      const eb  = ((f['EB Number'] || '').match(/^(EB-\d{2}[A-Z]{2}-[A-Z]{2,3}-\d{3})/i) || [])[1] || f['EB Number'] || '';
      const url = f['Shopify URL'] || '';
      const handleMatch = url.match(/\/products\/([^/?#]+)/);
      if (!handleMatch) { results.push({ eb, status: 'error', reason: 'bad URL' }); continue; }
      const handle = handleMatch[1];

      try {
        // Get Shopify product title + description
        const prodRes  = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products.json?handle=${encodeURIComponent(handle)}&fields=id,title,body_html`,
          { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
        const prodData = await prodRes.json();
        const product  = prodData.products && prodData.products[0];
        if (!product) { results.push({ eb, status: 'not-found', reason: 'no Shopify product' }); continue; }

        const prodTitle = product.title || '';
        const prodDesc  = stripItemNumberText((product.body_html || '').replace(EB_ITEM_NUMBER_RE, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g,' ').trim()).slice(0, 400);

        // Generate SEO meta via Claude
        const aiRes = await fetch(CLAUDE_URL, {
          method: 'POST',
          headers: claudeHeaders(ANTHROPIC_API_KEY, CLAUDE_FAST_MODEL),
          body: claudeBody({
            model: CLAUDE_FAST_MODEL, maxTokens: 2000,
            messages: [{ role: 'user', content:
              `Write a Google SEO meta description for this handmade floral product listing.\n` +
              `- Must be 140-160 characters (count carefully)\n` +
              `- Include 2-3 strong keywords from the title\n` +
              `- Describe the product enticingly, like a call to click\n` +
              `- Do NOT start with the exact title text\n` +
              `- Return ONLY the meta description text, nothing else\n\n` +
              `Product title: ${prodTitle}\n` +
              `Product description: ${prodDesc}`
            }]
          })
        });
        const aiData = await aiRes.json();
        const seoMeta = claudeReplyText(aiData);
        if (!seoMeta) { results.push({ eb, status: 'ai-failed', reason: 'empty AI response' }); continue; }

        // Write to Airtable
        await airtableReq(`${AT_INVENTORY_TBL}/${record.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ fields: { 'Listing Meta Description': seoMeta } })
        });

        // Update Shopify metafield
        const mfRes     = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products/${product.id}/metafields.json?namespace=global&key=description_tag`,
          { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
        const mfData    = await mfRes.json();
        const existingMf = mfData.metafields && mfData.metafields[0];
        if (existingMf) {
          await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products/${product.id}/metafields/${existingMf.id}.json`,
            { method: 'PUT', headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
              body: JSON.stringify({ metafield: { id: existingMf.id, value: seoMeta } }) });
        } else {
          await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/products/${product.id}/metafields.json`,
            { method: 'POST', headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
              body: JSON.stringify({ metafield: { namespace: 'global', key: 'description_tag', value: seoMeta, type: 'single_line_text_field' } }) });
        }

        results.push({ eb, status: 'updated', seoMeta, title: prodTitle });
        await new Promise(r => setTimeout(r, 500)); // rate-limit padding

      } catch(e) { results.push({ eb, status: 'error', reason: e.message }); }
    }

    res.json({ success: true, total: listed.length,
      updated: results.filter(r=>r.status==='updated').length,
      errors:  results.filter(r=>['error','ai-failed','not-found'].includes(r.status)).length,
      results });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Ensure the orders/create webhook is registered (idempotent, runs on startup) ──
// Registers a webhook pointing at THIS server so online Shopify orders auto-sync to
// Airtable. Safe on every boot: it checks for an existing subscription first, and
// requires the app to have the read_orders scope (already in the OAuth scope string).
async function ensureOrderWebhook() {
  if (!shopifyAccessToken) { console.log('orders webhook: no Shopify token yet — skipping registration (visit /auth).'); return; }
  if (!SERVER_URL) { console.warn('orders webhook: SERVER_URL not set — cannot register callback address.'); return; }
  const address = `${SERVER_URL.replace(/\/$/, '')}/webhooks/orders-create`;
  try {
    const listRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json?topic=orders/create&limit=250`, {
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken }
    });
    const listData = await listRes.json();
    if (!listRes.ok) { console.warn('orders webhook: could not list existing webhooks —', JSON.stringify(listData.errors || listData)); return; }
    const existing = (listData.webhooks || []).find(w => w.address === address);
    if (existing) { console.log(`orders webhook: already registered (#${existing.id}) → ${address}`); return; }
    const createRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json`, {
      method: 'POST',
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook: { topic: 'orders/create', address, format: 'json' } })
    });
    const createData = await createRes.json();
    if (!createRes.ok) { console.warn('orders webhook: registration FAILED —', JSON.stringify(createData.errors || createData), '(the app likely needs the read_orders scope granted)'); return; }
    console.log(`orders webhook: registered (#${createData.webhook && createData.webhook.id}) → ${address}`);
  } catch (e) { console.warn('orders webhook: registration error —', e.message); }
}

// Register the products/update webhook so Sale/Clearance markdowns made directly in
// Shopify sync back to Airtable. Mirrors ensureOrderWebhook; needs only read_products
// (already granted), so unlike the orders webhook it doesn't wait on a scope grant.
async function ensureProductWebhook() {
  if (!shopifyAccessToken) { console.log('products webhook: no Shopify token yet — skipping registration (visit /auth).'); return; }
  if (!SERVER_URL) { console.warn('products webhook: SERVER_URL not set — cannot register callback address.'); return; }
  const address = `${SERVER_URL.replace(/\/$/, '')}/webhooks/products-update`;
  try {
    const listRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json?topic=products/update&limit=250`, {
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken }
    });
    const listData = await listRes.json();
    if (!listRes.ok) { console.warn('products webhook: could not list existing webhooks —', JSON.stringify(listData.errors || listData)); return; }
    const existing = (listData.webhooks || []).find(w => w.address === address);
    if (existing) { console.log(`products webhook: already registered (#${existing.id}) → ${address}`); return; }
    const createRes = await fetch(`https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json`, {
      method: 'POST',
      headers: { 'X-Shopify-Access-Token': shopifyAccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook: { topic: 'products/update', address, format: 'json' } })
    });
    const createData = await createRes.json();
    if (!createRes.ok) { console.warn('products webhook: registration FAILED —', JSON.stringify(createData.errors || createData)); return; }
    console.log(`products webhook: registered (#${createData.webhook && createData.webhook.id}) → ${address}`);
  } catch (e) { console.warn('products webhook: registration error —', e.message); }
}

// ── Marketing queue: Pinterest, Instagram and Facebook drafts, approved by Patti before posting ──
// Approving posts automatically once the channel is connected; until then EB Master offers a
// by-hand fallback. Drafts live in the Airtable "Marketing Queue" table.
// Candidates come straight from Shopify (active, in stock) because older product handles
// don't follow the EB-number pattern; the Season_/Holiday_/Type_ tags drive seasonality.
const AT_MARKETING_TBL = 'tblUeywr9I8jflj0O';
// One row per piece per channel. All channels share the same columns: Description holds the
// pin description, Instagram caption or Facebook post, and Pin ID / Pin URL hold the live post.
const MKT_CHANNELS = ['Pinterest', 'Instagram', 'Facebook'];
const mktChannel = f => (f && f['Channel']) || 'Pinterest';
const MKT_EDITABLE_FIELDS = ['Pin Title', 'Pin text', 'Description', 'Board', 'Alt Text', 'Status', 'Pin URL', 'Notes', 'Scheduled for', 'Logo', 'Video version', 'Music'];
const MKT_STATUSES = ['Draft', 'Approved', 'Posted', 'Skipped'];
// Starter boards — the AI must pick one so boards stay few and searchable.
const PIN_BOARDS = [
  'Fall Front Door Wreaths', 'Fall Home Decor', 'Christmas Wreaths & Decor', 'Christmas Centerpieces',
  'Winter Home Decor', 'Spring Wreaths & Florals', 'Summer Porch & Patio Florals', 'Patriotic & Summer Wreaths',
  'Dining Table Centerpieces', 'Entryway & Console Florals', 'Wall Decor & Swags', 'Everyday Faux Florals'
];
// Seasonal calendar, timed to when stores set out seasonal displays and Pinterest shoppers start
// planning (about 6–10 weeks ahead). A theme is promoted from start to end (month, day); Easter
// moves, so its window is days relative to Easter Sunday. Product tags pick a theme's pieces.
// first: in automatic drafts this theme's pieces go ahead of the other in-season ones, reposts
// included. Spring starts Jan 1 (2026-12-30, was Feb 15) so its pieces fill in as soon as the
// Valentine's pieces run short; without `first` the many spring pieces would crowd those out.
// noEarlyStart: Pinterest's 30-day head start (MKT_CHANNEL_LEAD) doesn't apply, so spring pins
// also begin Jan 1 and not in early December.
// musicLean: while this theme is in season its music is suggested for every piece (see musicRank).
// yields: in outreach emails this theme's pieces come after those of every other in-season theme,
// so from Jan 1 businesses see spring and Valentine's pieces before winter ones.
const MKT_THEMES = [
  { name: "Valentine's Day", start: [12, 26], end: [2, 10], tags: /valentine/, first: true },
  { name: 'Winter', start: [12, 1], end: [2, 15], tags: /season_winter/, yields: true },
  { name: 'Spring', start: [1, 1], end: [5, 15], tags: /season_spring/, noEarlyStart: true, musicLean: true },
  { name: 'Easter', easter: [-56, 0], tags: /easter/ },
  { name: "Mother's Day", start: [3, 25], end: [5, 8], tags: /mother/ },
  { name: 'Fourth of July', start: [5, 15], end: [7, 3], tags: /fourth|memorial/ },
  { name: 'Summer', start: [5, 1], end: [8, 15], tags: /season_summer/ },
  { name: 'Fall', start: [8, 1], end: [10, 31], tags: /season_fall/ },
  { name: 'Halloween', start: [8, 15], end: [10, 25], tags: /halloween/ },
  { name: 'Thanksgiving', start: [9, 15], end: [11, 20], tags: /thanksgiving/ },
  { name: 'Christmas', start: [9, 15], end: [12, 18], tags: /christmas|xmas|poinsettia|santa|snowman|sleigh|ornament/ }
];
// Holiday focus: through the end of `until` (Omaha time), pieces that fit `theme` go ahead of
// everything else in marketing drafts, the weekly group post and outreach emails, and the theme
// stays in season through `until` even past its calendar end. Asked for 2026-11-05: Christmas
// pieces over all other listings until the end of December. Set to null to turn it off.
// cooldownDays (2026-12-01): shorter per-channel waits for focus pieces while the focus lasts, so
// Christmas pieces already posted in November come back on Facebook and Instagram before the
// holiday instead of waiting the usual 45 / 30 days. Channels not listed keep their normal wait.
// Turned off 2026-12-31 for spring. The Christmas push was:
// { theme: 'Christmas', until: '2026-12-31', cooldownDays: { Facebook: 21, Instagram: 14 } }
const MKT_FOCUS = null;
// Year-round angles Patti can pick by hand; not on the calendar.
const MKT_EXTRA_THEMES = [
  { name: 'Everyday', tags: /all[_ ]?season|everyday/ },
  { name: 'Sympathy & memorial', tags: /sympathy|funeral|memorial/ },
  { name: 'Weddings & showers', tags: /wedding|bridal|baby_shower/ }
];
const MKT_ALL_THEMES = [...MKT_THEMES, ...MKT_EXTRA_THEMES];
const MKT_DAY_MS = 24 * 60 * 60 * 1000;
const mktTagText = p => (p.tags || []).join(' ').toLowerCase();
// What themes match against: tags plus title, so a "Snowy Poinsettias" piece tagged only
// Season_Winter still counts as Christmas.
const mktThemeText = p => (mktTagText(p) + ' ' + String(p.title || '')).toLowerCase();
const mktTheme = name => MKT_ALL_THEMES.find(t => t.name === name) || null;
function mktEaster(y) { // Gregorian computus
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return new Date(Date.UTC(y, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1));
}
// Pinterest runs ahead of the other channels (2026-12-26). Its users plan 45–90 days before a
// holiday and a new pin takes weeks to reach search, so a theme starts PIN 30 days earlier there
// and stops 21 days earlier: Christmas pins run Aug 16 – Nov 27 instead of Sep 15 – Dec 18, and
// Valentine's pins start in late November. Before this, 74 December pins (mostly Christmas, some
// on Christmas Day) got 96 views and no saves. The holiday focus never stretches Pinterest past
// its own window. Instagram and Facebook keep the calendar as written.
const MKT_CHANNEL_LEAD = { Pinterest: { start: 30, end: 21 } };
function mktThemeWindows(t, y, ch) {
  const lead = { ...(MKT_CHANNEL_LEAD[ch] || { start: 0, end: 0 }) };
  if (t.noEarlyStart) lead.start = 0;
  const shift = w => ({ start: new Date(w.start.getTime() - lead.start * MKT_DAY_MS), end: new Date(w.end.getTime() - lead.end * MKT_DAY_MS) });
  if (t.easter) { const e = mktEaster(y).getTime(); return [{ start: new Date(e + t.easter[0] * MKT_DAY_MS), end: new Date(e + t.easter[1] * MKT_DAY_MS + MKT_DAY_MS - 1) }].map(shift); }
  const at = (yr, [mo, da], endOfDay) => new Date(Date.UTC(yr, mo - 1, da) + (endOfDay ? MKT_DAY_MS - 1 : 0));
  return (t.start[0] > t.end[0]
    ? [{ start: at(y - 1, t.start), end: at(y, t.end, true) }, { start: at(y, t.start), end: at(y + 1, t.end, true) }]
    : [{ start: at(y, t.start), end: at(y, t.end, true) }]).map(shift);
}
// The theme's window around `now` on a channel, or null when it isn't in season there now.
function mktThemeActive(t, now, ch) {
  const y = now.getUTCFullYear();
  return [...mktThemeWindows(t, y - 1, ch), ...mktThemeWindows(t, y, ch), ...mktThemeWindows(t, y + 1, ch)].find(w => w.start <= now && w.end >= now) || null;
}
// The holiday focus in force at `now`, or null. It ends at the close of `until` in Omaha (UTC−6).
// On a channel with a lead (Pinterest) the focus counts only while its theme is in season there.
function mktFocus(now = new Date(), ch) {
  if (!MKT_FOCUS || !mktTheme(MKT_FOCUS.theme)) return null;
  const end = new Date(Date.parse(MKT_FOCUS.until + 'T00:00:00Z') + MKT_DAY_MS + 6 * 60 * 60 * 1000 - 1);
  if (now > end) return null;
  if (MKT_CHANNEL_LEAD[ch]) {
    const w = mktThemeActive(mktTheme(MKT_FOCUS.theme), now, ch);
    if (!w) return null;
    const until = new Date(Math.min(end.getTime(), w.end.getTime()));
    return { theme: MKT_FOCUS.theme, until: until.toISOString().slice(0, 10), end: until };
  }
  return { theme: MKT_FOCUS.theme, until: MKT_FOCUS.until, end };
}
function mktFocusFit(p, now = new Date(), ch) {
  const f = mktFocus(now, ch);
  return !!f && mktTheme(f.theme).tags.test(mktThemeText(p));
}
// Themes in season now (soonest-ending first), then those starting within the next 3 weeks.
// While a holiday focus lasts, its theme is in season through the focus end and listed first.
// ch: the channel whose calendar to use (Pinterest runs ahead); none = the shared calendar.
function mktCalendar(now = new Date(), ch) {
  const out = [], focus = mktFocus(now, ch);
  for (const t of MKT_THEMES) {
    const wins = [...mktThemeWindows(t, now.getUTCFullYear(), ch), ...mktThemeWindows(t, now.getUTCFullYear() + 1, ch)];
    let w = wins.find(w => w.end >= now && w.start - now <= 21 * MKT_DAY_MS);
    const isFocus = !!focus && t.name === focus.theme;
    if (isFocus) w = { start: w && w.start <= now ? w.start : now, end: w && w.end > focus.end ? w.end : focus.end };
    if (w) out.push({ name: t.name, start: w.start.toISOString().slice(0, 10), end: isFocus && w.end === focus.end ? focus.until : w.end.toISOString().slice(0, 10), active: w.start <= now, focus: isFocus });
  }
  return out.sort((a, b) => (b.focus - a.focus) || (b.active - a.active) || a.end.localeCompare(b.end) || a.start.localeCompare(b.start));
}
// True when a piece fits an in-season theme marked `first` (Valentine's Day).
function mktFirstFit(p, now = new Date(), ch) {
  const t = mktThemeText(p);
  return mktCalendar(now, ch).some(c => c.active && mktTheme(c.name).first && mktTheme(c.name).tags.test(t));
}
// True when a piece fits an in-season theme that isn't marked `yields` (Winter).
function mktLeadSeasonFit(p, now = new Date()) {
  const t = mktThemeText(p);
  return mktCalendar(now).some(c => c.active && !mktTheme(c.name).yields && mktTheme(c.name).tags.test(t));
}
// The angle a piece gets by default: the first in-season theme it matches (the focus theme first).
function mktAutoTheme(p, now = new Date(), ch) {
  const t = mktThemeText(p);
  const hit = mktCalendar(now, ch).find(c => c.active && mktTheme(c.name).tags.test(t));
  return hit ? hit.name : '';
}

// Posting history per piece and channel, from the queue itself. A piece can be drafted again on a
// channel once nothing is open there and its last post (or skip) is that channel's wait old; Patti
// can pick a piece by hand any time.
// Waits per channel (2026-11-20, was 30 days everywhere): Pinterest rewards new pins of the same
// product, so a piece can go back there after 14 days when it has another photo or video to show;
// Facebook followers notice repeats soonest, so it waits longest.
const MKT_COOLDOWN_MS = 30 * MKT_DAY_MS;
const MKT_COOLDOWN_DAYS = { Pinterest: 14, Instagram: 30, Facebook: 45 };
const mktMediaCount = p => ((p && p.media && p.media.nodes) || []).filter(n => n && ((n.image && n.image.url) || n.sources)).length;
function mktCooldownMs(ch, p, now = Date.now()) {
  if (ch === 'Pinterest' && p && mktMediaCount(p) < 2) return MKT_COOLDOWN_MS; // nothing new to pin
  const normal = (MKT_COOLDOWN_DAYS[ch] || 30) * MKT_DAY_MS;
  const focusDays = MKT_FOCUS && MKT_FOCUS.cooldownDays && MKT_FOCUS.cooldownDays[ch];
  if (focusDays && p && mktFocusFit(p, new Date(now), ch)) return Math.min(normal, focusDays * MKT_DAY_MS);
  return normal;
}
const mktDue = (h, ch, p, now = Date.now()) => !h || (!h.open && now - h.last >= mktCooldownMs(ch, p, now));
// Everyday / all-season pieces come back in the automatic drafts no sooner than this after their
// last post on any channel, so they stay visible all year without crowding the seasonal pieces.
const MKT_EVERGREEN_GAP_MS = 42 * MKT_DAY_MS;
function mktHistory(records) {
  const out = {}; // sku → channel → { open, last, posts: [fields, newest first] }
  for (const r of records) {
    const f = r.fields || {}, sku = String(f['EB Number'] || '').trim();
    if (!sku) continue;
    const h = ((out[sku] = out[sku] || {})[mktChannel(f)] = (out[sku] || {})[mktChannel(f)] || { open: null, last: 0, posts: [], lastStatus: '' });
    if (f['Status'] === 'Draft' || f['Status'] === 'Approved') h.open = r;
    else {
      const at = Date.parse(f['Status changed'] || f['Drafted'] || '') || 0;
      // lastStatus: how the newest closed row ended (Posted or Skipped). A piece Patti skipped last
      // time is never auto-approved (see mktPinAutoOk).
      if (at >= h.last) h.lastStatus = f['Status'] || '';
      h.last = Math.max(h.last, at);
      if (f['Status'] === 'Posted') h.posts.push(f);
    }
  }
  for (const chans of Object.values(out)) for (const h of Object.values(chans)) h.posts.sort((a, b) => String(b['Status changed'] || '').localeCompare(String(a['Status changed'] || '')));
  return out;
}
const mktEverPosted = (hist, sku) => Object.values(hist[sku] || {}).some(h => h.posts.length);
const mktLastPosted = (hist, sku) => Math.max(0, ...Object.values(hist[sku] || {}).map(h => h.last));
// Condensed from the approved "Eternal Blooms Brand Voice Guide" (Claude Doc, 2026-10-25).
const PIN_VOICE_RULES = `Brand: Eternal Blooms by Patti — handcrafted, one-of-a-kind faux floral arrangements "for hearts & homes". Tagline: "Florals that bloom forever." Tone: warm, not gushing; specific over generic (name colors, flowers, textures, where it looks best); calm confidence, no hard sell or urgency tricks; helpful about placement (entryway, dining table, mantel, covered porch).
Pins describe the PIECE, with a light "handmade by Patti" touch (once, naturally — e.g. "handmade by Patti"). Never mention Omaha, Nebraska, or any location.
Formatting: sentence case for copy, Title Case for the pin title only. Use "&" in brand phrases. No emoji. No exclamation points. No hashtags. Numbers as digits. No price, "sale", or discount wording.
Use: handcrafted, handmade, one-of-a-kind, faux florals, artificial flowers, lifelike, lasts for years, no watering, low-maintenance, seasonal, timeless. Say "real-touch" or "premium greenery" only if the product text says so.
Never say: bespoke, made to order, small batches, free returns, fake, plastic, cheap, weatherproof, lasts forever outdoors, "no two are ever the same", "can never be recreated". Do not tout silk as a selling point. Outdoor pieces: "made for covered porches & sheltered spots".`;
// Instagram and Facebook differ from pins in who speaks (voice guide section 3). Shared word
// lists, tone and facts come from PIN_VOICE_RULES; these lines override its pin-only rules.
const SOCIAL_VOICE_RULES = `Instagram caption: about the PIECE (national audience), with the same light "handmade by Patti" touch. Never mention Omaha, Nebraska, or any location. Links aren't clickable on Instagram, so the call to action points to the shop "link in bio".
Facebook post: written by Patti in the first person ("I"), warm and local; mentioning Omaha is fine. At most one exclamation point. Signed "— Patti". Don't add a link; it is appended automatically.
Both: sentence case, no emoji, no price or sale wording, 0–3 relevant hashtags at the very end (or none). These rules replace the pin rules about exclamation points and hashtags.`;

// The app reads the queue on every open (for the home-screen badge), so keep a short-lived
// copy like the inventory cache; writes through this server update it in place.
const MKT_FRESH_MS = 5 * 60 * 1000;
const mktCache = { records: null, at: 0, loading: null, savedDuringLoad: new Map() };
// Requests that arrive while a reload is running share it: without this, every card's poll that
// landed in the reload's second or two started its own full reload (5,000+ Airtable calls a day,
// 2026-11-01). A failed reload keeps serving the old copy and tries again a minute later.
// Social post and checklist drafts use Haiku (2026-11-01, was Sonnet 4.5): short copy from a
// fixed brief, at about 1/30 of the cost. Haiku 5.5 thinks first (low effort keeps that brief), so
// the answer is read from the text blocks, not content[0], and max_tokens leaves room for thinking.
const MKT_DRAFT_MODEL = CLAUDE_FAST_MODEL; // claude-haiku-5-5, set in lib/claude.js
function claudeText(data) {
  if (data.stop_reason === 'max_tokens') throw new Error('Claude ran out of room before finishing the draft');
  if (data.stop_reason === 'refusal') throw new Error('Claude declined to write this draft');
  return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}
async function mktRecords({ force = false } = {}) {
  if (!force && mktCache.records && Date.now() - mktCache.at < MKT_FRESH_MS) return mktCache.records;
  if (!mktCache.loading) {
    mktCache.loading = mktFetchAll()
      .then(records => {
        // Rows saved while this reload was running are newer than what it fetched: put them back,
        // or a just-posted row reads as Approved again and posts twice (review, 2026-11-01).
        for (const r of mktCache.savedDuringLoad.values()) {
          const i = records.findIndex(x => x.id === r.id);
          if (i >= 0) records[i] = r; else records.unshift(r);
        }
        // Posts not yet saved as Posted in Airtable stay Posted here (see mktSavePosted).
        for (const [id, fields] of mktPostedUnsaved) {
          const i = records.findIndex(x => x.id === id);
          if (i >= 0) records[i] = { ...records[i], fields: { ...records[i].fields, ...fields } };
        }
        mktCache.records = records; mktCache.at = Date.now(); return records;
      })
      .catch(e => {
        if (!mktCache.records) throw e;
        console.warn('marketing: queue reload failed, using the last copy —', e.message);
        mktCache.at = Date.now() - MKT_FRESH_MS + 60 * 1000;
        return mktCache.records;
      })
      .finally(() => { mktCache.loading = null; mktCache.savedDuringLoad.clear(); });
  }
  return mktCache.loading;
}
function mktCacheUpsert(recs) {
  if (mktCache.loading) for (const r of recs) mktCache.savedDuringLoad.set(r.id, r);
  if (!mktCache.records) return;
  for (const r of recs) {
    const i = mktCache.records.findIndex(x => x.id === r.id);
    if (i >= 0) mktCache.records[i] = r; else mktCache.records.unshift(r);
  }
}
async function mktFetchAll() {
  let out = [], offset = null;
  do {
    let path = `${AT_MARKETING_TBL}?pageSize=100&sort%5B0%5D%5Bfield%5D=Drafted&sort%5B0%5D%5Bdirection%5D=desc`;
    if (offset) path += '&offset=' + encodeURIComponent(offset);
    const data = await airtableReq(path);
    out = out.concat(data.records || []);
    offset = data.offset || null;
  } while (offset);
  return out;
}

// Active, in-stock Shopify products with their SKU (= EB Number), tags, photos and videos.
// Reads up to 30 media per listing (was 10 until 2026-11-02): a short video added after the
// photos can sit past the 10th spot, and listings run to 19 media.
let mktCandCache = { at: 0, list: null };
async function mktShopifyCandidates() {
  if (mktCandCache.list && Date.now() - mktCandCache.at < MKT_FRESH_MS) return mktCandCache.list;
  const out = []; let cursor = null;
  do {
    const d = await shopifyGraphql(`query($after:String){products(first:100,after:$after,query:"status:active inventory_total:>0"){nodes{title handle onlineStoreUrl productType tags description(truncateAt:700) variants(first:1){nodes{sku}} media(first:30){nodes{... on MediaImage{image{url width height altText}} ... on Video{duration sources{url format width height}}}}} pageInfo{hasNextPage endCursor}}}`, { after: cursor });
    const conn = d && d.data && d.data.products;
    if (!conn) throw new Error('Shopify product query failed: ' + JSON.stringify((d && d.errors) || d));
    out.push(...conn.nodes.map(n => ({ ...n, description: stripItemNumberText(n.description) })));
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  mktCandCache = { at: Date.now(), list: out };
  return out;
}

// Portrait photos crop best into Pinterest's 2:3 frame, so prefer the tallest image. A repost
// passes `used` (image keys from earlier posts, newest first) and gets the tallest photo not
// posted yet, or, when every photo has been used, the one posted longest ago.
const mktImageKey = u => String(u || '').split('?')[0];
function mktPickImage(p, used = []) {
  const imgs = ((p.media && p.media.nodes) || []).map(n => n && n.image).filter(i => i && i.url);
  if (!imgs.length) return null;
  const tall = imgs.slice().sort((a, b) => (b.height / b.width) - (a.height / a.width));
  if (!used.length) return tall[0];
  return tall.find(i => !used.includes(mktImageKey(i.url)))
    || tall.slice().sort((a, b) => used.indexOf(mktImageKey(b.url)) - used.indexOf(mktImageKey(a.url)))[0];
}
// What earlier posts of a piece showed, on any channel: image keys newest first, and whether the
// most recent post was a video. Reposts use these to show something different.
function mktUsedMedia(hist, sku) {
  const posts = Object.values(hist[sku] || {}).flatMap(h => h.posts)
    .sort((a, b) => String(b['Status changed'] || '').localeCompare(String(a['Status changed'] || '')));
  return { images: [...new Set(posts.map(f => mktImageKey(f['Image URL'])).filter(Boolean))], lastWasVideo: !!posts[0] && posts[0]['Media'] === 'Video' };
}

// Listing videos become video pins when Pinterest will show them well: at least 4 s long
// (Pinterest's minimum) and vertical or square (landscape plays tiny in the feed). Shopify
// keeps MP4 renditions of each .mov upload; take the largest one, up to 1080×1920. A listing
// with a long and a short video uses the shortest one that qualifies (2026-11-02); one under
// 12 s is too short for the social cut and posts as it is.
const PIN_VIDEO_MIN_MS = 4000;
function mktPickVideo(p) {
  const vids = ((p.media && p.media.nodes) || []).filter(n => n && n.sources && n.duration >= PIN_VIDEO_MIN_MS)
    .sort((a, b) => a.duration - b.duration);
  for (const v of vids) {
    const mp4 = v.sources.filter(s => s.format === 'mp4' && s.url && s.height >= s.width && s.height <= 1920)
      .sort((a, b) => b.height - a.height)[0];
    if (mp4) return mp4.url;
  }
  return null;
}

// Where a pin points once its piece sells: the matching in-stock collection.
const SHOP_COLLECTIONS_URL = 'https://eternalbloomsbypatti.com/collections/';
function mktSimilarUrl(p) {
  const t = (p.tags || []).join(' ').toLowerCase();
  if (p.productType === 'Wreath') return SHOP_COLLECTIONS_URL + 'wreaths';
  if (p.productType === 'Outdoor planter') return SHOP_COLLECTIONS_URL + 'outdoor-planters';
  for (const s of ['fall', 'winter', 'spring', 'summer']) if (t.includes('season_' + s)) return SHOP_COLLECTIONS_URL + s + '-arrangements';
  if (/season_all[_ ]?season/.test(t)) return SHOP_COLLECTIONS_URL + 'all-season-arrangements';
  return SHOP_COLLECTIONS_URL + 'shop-all';
}

// Shop links in posts carry UTM tags so Shopify's reports can credit visits and sales to the
// channel and piece: utm_source = channel, utm_content = EB number, utm_campaign = new or repost.
// Visits from inside the Instagram/Facebook apps otherwise often show up as "direct".
function mktTrackedUrl(url, f, { sold = false } = {}) {
  if (!url) return url;
  try {
    const u = new URL(url);
    u.searchParams.set('utm_source', mktChannel(f).toLowerCase());
    u.searchParams.set('utm_medium', 'social');
    u.searchParams.set('utm_campaign', sold ? 'sold-redirect' : f['Post type'] === 'Repost' ? 'repost' : 'new-post');
    if (f['EB Number']) u.searchParams.set('utm_content', f['EB Number']);
    return u.toString();
  } catch (e) { return url; }
}
// The post text with every plain copy of the product link swapped for the tagged one.
const mktTrackText = (text, f) => f['Product URL'] ? String(text || '').split(f['Product URL']).join(mktTrackedUrl(f['Product URL'], f)) : text;

// Dec 26 onward (Omaha time), when "in time for Christmas" no longer applies.
function mktAfterChristmas(now = new Date()) {
  const d = new Date(now.getTime() - 6 * 60 * 60 * 1000);
  return d.getUTCMonth() === 11 && d.getUTCDate() >= 26;
}
function mktSeasonScore(p, now, ch) {
  const t = mktTagText(p);
  if (mktAutoTheme(p, now, ch)) return 2;
  if (/all[_ ]?season|everyday/.test(t) || !/season_|holiday_/.test(t)) return 1;
  return 0;
}

// Extra prompt lines for a seasonal angle and for reposts (earlier text the AI must not repeat).
function mktAngleLines(theme, previous, what) {
  const lines = [];
  if (theme) lines.push(`Seasonal angle: present this piece for ${theme} — how and where it fits that season or occasion. Stay truthful to what the piece is; if it only loosely fits, keep the angle light.`);
  if (theme === 'Christmas' && mktAfterChristmas()) lines.push('Christmas Day has passed: present it as winter decor that can stay out through January and February, or as a piece to keep for next Christmas. Never imply it will arrive before Christmas.');
  if (previous && previous.length) lines.push(`This piece has been posted before. Write a FRESH ${what}: a different opening, different details emphasized, and no sentence reused from these earlier versions:\n${previous.map(t => '- ' + String(t).replace(/\s+/g, ' ').slice(0, 400)).join('\n')}`);
  return lines.join('\n');
}

// Each draft is written on its own, so without help every one opened the same way (2026-11-02:
// 28 of 32 Facebook posts began "I loved…/I love…/I had…", all 32 Instagram captions and 25 of 26
// pins began "This …"). Each draft now gets an opening style dealt from a shuffled deck, the
// channel's recent openings to steer clear of, and a ban on the old crutch starts.
const MKT_OPENERS = {
  Facebook: [
    'open with a color or a flower in the piece, named plainly (e.g. "Deep burgundy peonies and…")',
    'open with a short question to the reader about their home or the season',
    'open with a quick moment from the workbench — what she reached for first, or what changed as it came together',
    'open with the spot in a home it is made for (a mantel, a front door, a dining table)',
    'open with the season or occasion it is ready for',
    'open with one small detail up close — a texture, a ribbon, a pinecone, a stem',
    'open with who it would make a good gift for, or the moment it suits',
    'open with a short, plain line that this piece is finished and ready (vary the wording)'
  ],
  Instagram: [
    'open with a color or flower name',
    'open with the place it looks best (entryway, mantel, table, porch)',
    'open with the season or occasion',
    'open with a texture or small detail',
    'open with a short question to the reader',
    'open with a short sensory phrase (a fragment is fine)',
    'open with the type of piece named directly (e.g. "Swag, wreath, centerpiece…"), not with "This"'
  ],
  Pinterest: [
    'open the description with the piece type and its colors (e.g. "Burgundy & gold winter swag…")',
    'open the description with where it goes (e.g. "For a farmhouse mantel…")',
    'open the description with the season or occasion',
    'open the description with its standout flowers or greenery'
  ]
};
const MKT_BANNED_OPENINGS = {
  Facebook: { re: /^\s*(i\s+(loved|love|had|just)\b|i'm\s+so\b|there's\s+something\b)/i, text: 'Do NOT start with "I loved", "I love", "I had", "I just", "I\'m so" or "There\'s something". Patti can still say "I", just not as the very first word every time.' },
  Instagram: { re: /^\s*(this|meet)\b/i, text: 'Do NOT start with "This" or "Meet".' },
  Pinterest: { re: /^\s*(this|a handcrafted|a handmade)\b/i, text: 'Do NOT start the description with "This", "A handcrafted" or "A handmade".' }
};
function mktOpenerDeck() {
  const decks = {};
  return ch => {
    const list = MKT_OPENERS[ch] || [];
    if (!decks[ch] || !decks[ch].length) decks[ch] = list.slice().sort(() => Math.random() - 0.5);
    return decks[ch].pop();
  };
}
const mktOpening = text => String(text || '').replace(/^["'\s]+/, '').split(/\s+/).slice(0, 6).join(' ');
// The newest 12 openings per channel, from the queue (newest first) and drafts made this run.
function mktRecentOpenings(records) {
  const out = { Pinterest: [], Instagram: [], Facebook: [] };
  for (const r of records) {
    const f = r.fields || {}, list = out[mktChannel(f)];
    if (list && f['Description'] && list.length < 12) list.push(mktOpening(f['Description']));
  }
  return out;
}
function mktOpeningLines(ch, style, recent) {
  const b = MKT_BANNED_OPENINGS[ch];
  const lines = [`Opening for the ${ch === 'Pinterest' ? 'pin description' : ch + ' ' + (ch === 'Facebook' ? 'post' : 'caption')}: ${style}. ${b ? b.text : ''}`];
  if (recent && recent.length) lines.push(`Recent ${ch} posts opened like this; start differently from ALL of them (different first two words, different sentence shape):\n${recent.map(t => '- ' + t + '…').join('\n')}`);
  return lines.join('\n');
}
const mktBadOpening = (ch, text, recent) => {
  const two = t => mktOpening(t).split(' ').slice(0, 2).join(' ').toLowerCase();
  return (MKT_BANNED_OPENINGS[ch] && MKT_BANNED_OPENINGS[ch].re.test(text)) || (recent || []).some(t => two(t) === two(text));
};

async function mktDraftPin(p, img, ctx = {}) {
  const textPrompt = `${PIN_VOICE_RULES}
${mktAngleLines(ctx.theme, ctx.previous, 'pin')}
${ctx.opener ? mktOpeningLines('Pinterest', ctx.opener, ctx.recent) : ''}

Write ONE Pinterest pin for this product.
- title: under 100 characters, Title Case, starting with the search phrase a shopper would type (e.g. "Fall Door Wreath", "Farmhouse Dining Table Centerpiece"), then the standout detail.
- description: 2–3 sentences, under 500 characters. Sentence 1 says what it is and where it goes. Weave in 2–3 search phrases naturally. Include the light "handmade by Patti" touch. End with a soft call to action such as "Shop this one-of-a-kind piece."
- board: EXACTLY one of: ${PIN_BOARDS.join(' | ')}${ctx.boards && ctx.boards.length ? `\n  This piece was pinned before to: ${ctx.boards.join(', ')}. Pick a different board from the list when another one genuinely fits the piece; keep the same board only if nothing else fits.` : ''}${ctx.titles && ctx.titles.length ? `\n- The title must be new: earlier pins of this piece were titled ${ctx.titles.map(t => '"' + t + '"').join(', ')}. Use a different search phrase first (another way a shopper would search for it) and a different standout detail.` : ''}
- alt_text: one plain sentence describing what the photo shows, for screen readers.
- pin_text: the headline printed on the pin image, read at a glance while scrolling. 2–5 words, at most 30 characters, Title Case, no punctuation at the end. Say what it is or the idea it gives the shopper (e.g. "Winter Table Centerpiece", "Front Door Wreath Idea", "Valentine's Table Decor"). Never the brand name, a price or "sale".
${img ? 'The product photo is attached — use what you can see.' : ''}

Product title: ${p.title}
Product type: ${p.productType || 'arrangement'}
Tags: ${(p.tags || []).join(', ')}
Product description: ${p.description || ''}

Return ONLY valid JSON, no code fences: {"title": "...", "description": "...", "board": "...", "alt_text": "...", "pin_text": "..."}`;
  const content = img
    ? [{ type: 'image', source: { type: 'url', url: img.url } }, { type: 'text', text: textPrompt }]
    : textPrompt;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MKT_DRAFT_MODEL, max_tokens: 4000, output_config: { effort: 'low' }, messages: [{ role: 'user', content }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || 'Anthropic API error');
  const raw = claudeText(data).trim();
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  const parsed = JSON.parse((s >= 0 && e > s) ? raw.slice(s, e + 1).replace(/\r?\n/g, ' ') : raw);
  return {
    title: String(parsed.title || '').trim().slice(0, 100),
    description: String(parsed.description || '').trim().slice(0, 500),
    board: PIN_BOARDS.includes(parsed.board) ? parsed.board : 'Everyday Faux Florals',
    alt_text: String(parsed.alt_text || '').trim().slice(0, 500),
    pin_text: pinTextClean(parsed.pin_text)
  };
}

// One call drafts both the Instagram caption and the Facebook post for a piece.
async function mktDraftSocial(p, img, ctx = {}) {
  const prev = ctx.previous || {};
  const textPrompt = `${PIN_VOICE_RULES}
${SOCIAL_VOICE_RULES}
${mktAngleLines(ctx.theme, [], '')}
${(prev.Instagram || []).length ? mktAngleLines('', prev.Instagram, 'Instagram caption') : ''}
${(prev.Facebook || []).length ? mktAngleLines('', prev.Facebook, 'Facebook post') : ''}
${ctx.openers ? mktOpeningLines('Instagram', ctx.openers.Instagram, (ctx.recent || {}).Instagram) : ''}
${ctx.openers ? mktOpeningLines('Facebook', ctx.openers.Facebook, (ctx.recent || {}).Facebook) : ''}

Write an Instagram caption and a Facebook post for this product. The two must not open the same way.
- instagram: 2–4 short sentences, under 600 characters before any hashtags. What it is, the standout details, where it looks best. End with a soft call to action that points to the link in bio (vary the wording; "Shop this one-of-a-kind piece at the link in bio" is one option, not the only one).
- facebook: 2–4 sentences in Patti's own voice, under 600 characters: something true about the piece and where it would look at home, plus at most one personal note from making it. Vary sentence length and shape. Sign off "— Patti".
${img ? 'The product photo is attached — use what you can see.' : ''}

Product title: ${p.title}
Product type: ${p.productType || 'arrangement'}
Tags: ${(p.tags || []).join(', ')}
Product description: ${p.description || ''}

Return ONLY valid JSON, no code fences: {"instagram": "...", "facebook": "..."}`;
  const content = img
    ? [{ type: 'image', source: { type: 'url', url: img.url } }, { type: 'text', text: textPrompt }]
    : textPrompt;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MKT_DRAFT_MODEL, max_tokens: 4000, output_config: { effort: 'low' }, messages: [{ role: 'user', content }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || 'Anthropic API error');
  const raw = claudeText(data).trim();
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  const parsed = JSON.parse((s >= 0 && e > s) ? raw.slice(s, e + 1).replace(/\r?\n/g, ' ') : raw);
  return {
    instagram: String(parsed.instagram || '').trim().slice(0, 2200),
    facebook: String(parsed.facebook || '').trim().slice(0, 2000)
  };
}

// Pinterest reposts that skip Patti's review (asked for 2026-12-13). Pinterest posts 3 times a
// day, so the queue emptied faster than Patti could approve it. A Pinterest draft is approved
// automatically, and booked into the next free slot, only when it is a fresh pin of something
// she has already approved there: the piece was pinned before, its newest Pinterest row ended
// Posted (not Skipped), the photo differs from its last pin and from any pin in the past 60 days,
// and the title differs from every earlier pin of it. Anything else stays a Draft for her.
// New pieces, Instagram and Facebook always wait for her, and so do pieces she picks by hand.
// She can still skip an auto-approved pin any time before its slot. PIN_AUTO_APPROVE=off on
// Render turns this off without a code change.
const MKT_PIN_AUTO_APPROVE = !/^(off|false|0|no)$/i.test(String(process.env.PIN_AUTO_APPROVE || '').trim());
const MKT_PIN_FRESH_IMAGE_MS = 60 * MKT_DAY_MS;
const mktTitleKey = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Why a drafted pin can't be auto-approved, or '' when it can.
function mktPinAutoBlock(hPin, pin, imgUrl, nowMs = Date.now()) {
  if (!hPin || !hPin.posts.length) return 'never pinned before';
  if (hPin.lastStatus !== 'Posted') return 'skipped last time';
  if (!pin.title || !pin.description) return 'empty title or description';
  const recent = hPin.posts.filter((f, i) => i === 0 || nowMs - (Date.parse(f['Status changed'] || '') || 0) < MKT_PIN_FRESH_IMAGE_MS);
  if (recent.some(f => mktImageKey(f['Image URL']) === mktImageKey(imgUrl))) return 'same photo as a recent pin';
  if (hPin.posts.some(f => mktTitleKey(f['Pin Title']) === mktTitleKey(pin.title))) return 'same title as an earlier pin';
  return '';
}

// Draft posts. Nothing is posted; rows land as Draft (except auto-approved Pinterest reposts,
// above). `count` is the number of pieces.
//   mode 'auto'     — the button and the weekly run: never-posted pieces first (in-season ones
//                     ahead), then reposts of in-season pieces whose last post is oldest.
//   theme           — only pieces tagged for that theme, never-posted first, then oldest post.
//   mode 'surprise' — random pieces that are due.
//   skus            — Patti's picks: drafted on every chosen channel with nothing open, even
//                     inside the cooldown.
// opts.theme also sets the angle; '' means no angle, undefined means the in-season default.
async function mktDraftBatch(count, opts = {}) {
  const [queue, products] = await Promise.all([mktRecords(), mktShopifyCandidates(), invEnsure()]);
  const hist = mktHistory(queue), nowD = new Date(), nowMs = nowD.getTime();
  const chans = (Array.isArray(opts.channels) && opts.channels.length ? opts.channels : MKT_CHANNELS).filter(ch => MKT_CHANNELS.includes(ch));
  const h = (sku, ch) => (hist[sku] || {})[ch];
  const cands = products
    .map(p => ({ p, sku: String((p.variants.nodes[0] || {}).sku || '').trim(), img: mktPickImage(p), video: mktPickVideo(p) }))
    .filter(c => c.sku && c.img && c.p.onlineStoreUrl);
  let eligible;
  if (Array.isArray(opts.skus) && opts.skus.length) {
    eligible = cands.filter(c => opts.skus.includes(c.sku)).map(c => ({ ...c, channels: chans.filter(ch => !(h(c.sku, ch) || {}).open) }));
  } else {
    let list = cands.map(c => ({ ...c, channels: chans.filter(ch => mktDue(h(c.sku, ch), ch, c.p, nowMs)) })).filter(c => c.channels.length);
    const theme = opts.theme ? mktTheme(opts.theme) : null;
    if (theme) list = list.filter(c => theme.tags.test(mktThemeText(c.p)));
    const fresh = list.filter(c => !mktEverPosted(hist, c.sku)), seen = list.filter(c => mktEverPosted(hist, c.sku));
    const byOldest = (a, b) => mktLastPosted(hist, a.sku) - mktLastPosted(hist, b.sku);
    if (opts.mode === 'surprise') list = list.map(c => ({ c, k: Math.random() })).sort((a, b) => a.k - b.k).map(x => x.c);
    else if (theme) list = [...fresh.sort(() => Math.random() - 0.5), ...seen.sort(byOldest)];
    else {
      // When the new pieces run out, reuse beats switching seasons (2026-11-20). In order: the
      // holiday focus (never posted, then reposts oldest first), pieces for a theme marked `first`
      // (Valentine's Day; same), other in-season pieces (same),
      // then everyday pieces (reposts only once MKT_EVERGREEN_GAP_MS has passed). Pieces for a
      // season that isn't on yet are never used as filler: a short batch is better than spring
      // flowers in December, and next week's run picks up whatever has come due by then.
      // A batch for one channel (the Pinterest top-up) ranks by that channel's calendar.
      const lc = chans.length === 1 ? chans[0] : undefined;
      const fit = c => mktFocusFit(c.p, nowD, lc);
      const lead = c => !fit(c) && mktFirstFit(c.p, nowD, lc);
      const inSeason = c => !fit(c) && !lead(c) && !!mktAutoTheme(c.p, nowD, lc);
      const evergreen = c => !fit(c) && !lead(c) && !inSeason(c) && mktSeasonScore(c.p, nowD, lc) === 1;
      const shuffle = a => a.map(c => ({ c, k: Math.random() })).sort((x, y) => x.k - y.k).map(x => x.c);
      list = [
        ...shuffle(fresh.filter(fit)),
        ...seen.filter(fit).sort(byOldest),
        ...shuffle(fresh.filter(lead)),
        ...seen.filter(lead).sort(byOldest),
        ...shuffle(fresh.filter(inSeason)),
        ...seen.filter(inSeason).sort(byOldest),
        ...shuffle(fresh.filter(evergreen)),
        ...seen.filter(c => evergreen(c) && nowMs - mktLastPosted(hist, c.sku) >= MKT_EVERGREEN_GAP_MS).sort(byOldest)
      ];
    }
    eligible = list;
    // Pinterest runs ahead of the season (MKT_CHANNEL_LEAD): a piece whose season is over there,
    // or not yet on, gets no pin in an automatic batch, though Instagram and Facebook may still
    // post it. Patti's own picks (a theme or pieces) are left alone.
    if (!theme && opts.mode !== 'surprise') {
      const pinOk = p => mktFocusFit(p, nowD, 'Pinterest') || !!mktAutoTheme(p, nowD, 'Pinterest') || mktSeasonScore(p, nowD, 'Pinterest') === 1;
      eligible = eligible.map(c => c.channels.includes('Pinterest') && !pinOk(c.p) ? { ...c, channels: c.channels.filter(ch => ch !== 'Pinterest') } : c);
    }
  }
  eligible = eligible.filter(c => c.channels.length);
  const pool = eligible.slice(0, count);
  const created = [], failed = [];
  const autoPins = MKT_PIN_AUTO_APPROVE && opts.autoApprovePins !== false && !(Array.isArray(opts.skus) && opts.skus.length);
  const booked = queue.slice(); // slots taken so far, including pins auto-approved in this run
  const deal = mktOpenerDeck(), recent = mktRecentOpenings(queue);
  const noteOpening = (ch, text) => { recent[ch].unshift(mktOpening(text)); recent[ch].length = Math.min(recent[ch].length, 12); };
  for (const c of pool) {
    try {
      const inv = invFindBySku(c.sku)[0];
      const now = new Date().toISOString();
      const theme = opts.theme !== undefined ? opts.theme : mktAutoTheme(c.p, nowD);
      const prev = ch => ((h(c.sku, ch) || {}).posts || []).slice(0, 2).map(f => f['Description']);
      // A repost shows something new: a photo not posted before (or the one posted longest ago),
      // and a photo instead of the video when the last post was the video.
      const used = mktUsedMedia(hist, c.sku);
      const img = mktPickImage(c.p, used.images) || c.img;
      const video = c.video && !used.lastWasVideo ? c.video : null;
      const base = {
        'EB Number': c.sku, 'Status': 'Draft', 'Product URL': c.p.onlineStoreUrl, 'Image URL': img.url,
        'Similar URL': mktSimilarUrl(c.p), 'Media': video ? 'Video' : 'Photo', 'Drafted': now, 'Status changed': now, 'Theme': theme || ''
      };
      if (video) base['Video URL'] = video;
      if (inv) base['Inventory'] = [inv.id];
      const type = ch => ((h(c.sku, ch) || {}).posts || []).length ? 'Repost' : 'New';
      if (c.channels.includes('Pinterest')) {
        const hPin = h(c.sku, 'Pinterest'), pastPins = (hPin || {}).posts || [];
        const pinTheme = opts.theme !== undefined ? opts.theme : mktAutoTheme(c.p, nowD, 'Pinterest');
        const pinCtx = {
          theme: pinTheme, recent: recent.Pinterest,
          previous: pastPins.slice(0, 2).map(f => (f['Pin Title'] || '') + ' — ' + (f['Description'] || '')),
          boards: [...new Set(pastPins.slice(0, 3).map(f => f['Board']).filter(Boolean))],
          titles: pastPins.slice(0, 6).map(f => f['Pin Title']).filter(Boolean)
        };
        const usedTitle = t => pastPins.some(f => mktTitleKey(f['Pin Title']) === mktTitleKey(t));
        let pin = await mktDraftPin(c.p, img, { ...pinCtx, opener: deal('Pinterest') });
        // One redraft, with a different style, when the model still fell back on a used opening
        // or repeated an earlier title of this piece.
        if (mktBadOpening('Pinterest', pin.description, recent.Pinterest) || usedTitle(pin.title)) pin = await mktDraftPin(c.p, img, { ...pinCtx, opener: deal('Pinterest') });
        noteOpening('Pinterest', pin.description);
        const row = { ...base, 'Theme': pinTheme || '', 'Channel': 'Pinterest', 'Post type': type('Pinterest'), 'Pin Title': pin.title, 'Description': pin.description, 'Board': pin.board, 'Alt Text': pin.alt_text, 'Pin text': pin.pin_text };
        if (autoPins && !mktPinAutoBlock(hPin, pin, img.url, nowMs)) {
          // Auto-approved pins post the photo: a video would wait on the video maker first.
          row['Media'] = 'Photo'; delete row['Video URL'];
          const slot = mktNextSlot('Pinterest', booked, new Date());
          row['Status'] = 'Approved'; row['Scheduled for'] = slot.toISOString();
          row['Notes'] = 'Auto-approved Pinterest repost: a new photo and new wording of a piece already pinned. Skip it before its slot to stop it.';
          booked.push({ fields: { 'Channel': 'Pinterest', 'Status': 'Approved', 'Scheduled for': row['Scheduled for'] } });
        }
        created.push({ fields: row });
      }
      if (c.channels.includes('Instagram') || c.channels.includes('Facebook')) {
        const socialCtx = { theme, recent, previous: { Instagram: prev('Instagram'), Facebook: prev('Facebook') } };
        let social = await mktDraftSocial(c.p, img, { ...socialCtx, openers: { Instagram: deal('Instagram'), Facebook: deal('Facebook') } });
        if (mktBadOpening('Instagram', social.instagram, recent.Instagram) || mktBadOpening('Facebook', social.facebook, recent.Facebook))
          social = await mktDraftSocial(c.p, img, { ...socialCtx, openers: { Instagram: deal('Instagram'), Facebook: deal('Facebook') } });
        noteOpening('Instagram', social.instagram); noteOpening('Facebook', social.facebook);
        if (c.channels.includes('Instagram')) created.push({ fields: { ...base, 'Channel': 'Instagram', 'Post type': type('Instagram'), 'Pin Title': c.p.title, 'Description': social.instagram } });
        if (c.channels.includes('Facebook')) created.push({ fields: { ...base, 'Channel': 'Facebook', 'Post type': type('Facebook'), 'Pin Title': c.p.title, 'Description': social.facebook + '\n\n' + c.p.onlineStoreUrl } });
      }
    } catch (e) { failed.push({ sku: c.sku, error: e.message }); }
  }
  const records = [];
  for (let i = 0; i < created.length; i += 10) {
    const data = await airtableReq(AT_MARKETING_TBL, { method: 'POST', body: JSON.stringify({ records: created.slice(i, i + 10), typecast: true }) });
    records.push(...(data.records || []));
  }
  mktCacheUpsert(records);
  if (records.some(r => cutWanted(r.fields || {}))) cutKick('new video drafts');
  records.filter(r => cutWanted(r.fields || {})).forEach(r => cutForRow(r.fields)); // ready by review time
  // Auto-approved pins get their logo now, as approving by hand does; the 5-minute tick posts them.
  const autoApproved = records.filter(r => (r.fields || {})['Status'] === 'Approved');
  autoApproved.forEach(r => mktBrandRow(r.fields).catch(() => {}));
  return { records, failed, remaining: eligible.length - pool.length, autoApproved: autoApproved.length };
}

// Drafts without anyone tapping a button. This runs on every queue read (the app's open) and on
// the 5-minute posting tick: a background batch when nothing was drafted in the last 7 days and
// fewer than 5 drafts are waiting, or a runway top-up (below) when a channel is running low. The
// same pass re-points pins for pieces that sold through a path that didn't call mktHandleSold.
const MKT_AUTO_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const MKT_AUTO_BATCH = 5;
let mktAutoBusy = false, mktSweepAt = 0;

// Runway (2026-12-13): the weekly batch alone let Pinterest run dry, because it posts 3 a day and
// a batch gives it 1 pin per piece. So drafting also starts when a channel has fewer than
// MKT_RUNWAY_LOW_DAYS of approved posts booked ahead. Pinterest then gets its own batch, sized to
// book it MKT_RUNWAY_TARGET_DAYS ahead; Instagram and Facebook get an ordinary batch for the low
// ones. A channel with MKT_DRAFT_BACKLOG drafts already waiting gets nothing more (Patti is
// behind, so more drafts would only pile up), and top-ups are at least MKT_TOPUP_GAP_MS apart.
const MKT_RUNWAY_LOW_DAYS = 4;
const MKT_RUNWAY_TARGET_DAYS = 7;
const MKT_DRAFT_BACKLOG = 10;
const MKT_TOPUP_GAP_MS = 12 * 60 * 60 * 1000;
const MKT_PIN_TOPUP_MAX = 10;
let mktTopUpAt = 0;
// Per channel: approved posts still to go out (stuck ones with a Post error don't count), the
// channel's posts per day today, the days that covers, and drafts waiting for Patti.
function mktRunway(records, now = new Date()) {
  const out = {};
  for (const ch of MKT_CHANNELS) {
    const rows = records.map(r => r.fields || {}).filter(f => mktChannel(f) === ch);
    const booked = rows.filter(f => f['Status'] === 'Approved' && !f['Post error']).length;
    const perDay = mktSlotsPerDay(ch, mktLocalDay(now));
    out[ch] = { booked, perDay, days: Math.round(booked / perDay * 10) / 10, drafts: rows.filter(f => f['Status'] === 'Draft').length };
  }
  return out;
}
// Which channels need a top-up now, and how many Pinterest pieces to draft.
function mktTopUpPlan(records, now = new Date()) {
  const run = mktRunway(records, now);
  const low = MKT_CHANNELS.filter(ch => run[ch].days < MKT_RUNWAY_LOW_DAYS && run[ch].drafts < MKT_DRAFT_BACKLOG);
  const p = run.Pinterest;
  const pinCount = low.includes('Pinterest') ? Math.max(1, Math.min(MKT_PIN_TOPUP_MAX, Math.ceil(MKT_RUNWAY_TARGET_DAYS * p.perDay) - p.booked - p.drafts)) : 0;
  return { run, low, pinCount, social: low.filter(ch => ch !== 'Pinterest') };
}

function mktMaybeAutoRun(records, { post = true } = {}) {
  if (post && (PINTEREST_APP_SECRET || PINTEREST_ACCESS_TOKEN || META_APP_SECRET)) Promise.all([pinLoadAuth(), metaLoadAuth()]).then(() => mktPostPending(records, { skipErrored: true })).catch(e => console.warn('marketing: posting approved posts failed —', e.message));
  if (mktAutoBusy || !shopifyAccessToken || !ANTHROPIC_API_KEY) return;
  const lastDrafted = Math.max(0, ...records.map(r => Date.parse((r.fields || {})['Drafted'] || '') || 0));
  const waiting = new Set(records.filter(r => (r.fields || {})['Status'] === 'Draft').map(r => r.fields['EB Number'])).size;
  const draftDue = Date.now() - lastDrafted > MKT_AUTO_EVERY_MS && waiting < MKT_AUTO_BATCH;
  const plan = mktTopUpPlan(records);
  const topUpDue = !draftDue && plan.low.length > 0 && Date.now() - mktTopUpAt > MKT_TOPUP_GAP_MS;
  const sweepDue = Date.now() - mktSweepAt > 24 * 60 * 60 * 1000;
  if (!draftDue && !topUpDue && !sweepDue) return;
  mktAutoBusy = true;
  (async () => {
    if (sweepDue) {
      mktSweepAt = Date.now();
      await mktSoldSweep();
      await mktPruneQueue().catch(e => console.warn('marketing: queue clean-up failed —', e.message));
    }
    if (draftDue) {
      const out = await mktDraftBatch(MKT_AUTO_BATCH);
      console.log(`marketing: weekly auto-draft created ${out.records.length} draft(s)` + (out.autoApproved ? ` (${out.autoApproved} Pinterest auto-approved)` : '') + (out.failed.length ? `, ${out.failed.length} failed` : ''));
    }
    if (topUpDue) {
      mktTopUpAt = Date.now();
      const runway = plan.low.map(ch => `${ch} ${plan.run[ch].days} days`).join(', ');
      if (plan.social.length) {
        const out = await mktDraftBatch(MKT_AUTO_BATCH, { channels: plan.social });
        console.log(`marketing: low runway (${runway}): ${out.records.length} ${plan.social.join('/')} draft(s)` + (out.failed.length ? `, ${out.failed.length} failed` : ''));
      }
      if (plan.pinCount) {
        const out = await mktDraftBatch(plan.pinCount, { channels: ['Pinterest'] });
        console.log(`marketing: low runway (${runway}): ${out.records.length} Pinterest pin(s), ${out.autoApproved} auto-approved` + (out.failed.length ? `, ${out.failed.length} failed` : ''));
      }
    }
  })().catch(e => console.warn('marketing: auto run failed —', e.message)).finally(() => { mktAutoBusy = false; });
}

// GET /marketing/prune — what the daily queue clean-up would delete now (nothing is deleted).
app.get('/marketing/prune', async (req, res) => {
  try {
    const out = await mktPruneQueue({ dryRun: true });
    const byWhy = {};
    for (const r of out.rows) byWhy[r.why] = (byWhy[r.why] || 0) + 1;
    res.json({ due: out.due, byWhy, perRunCap: MKT_PRUNE_MAX, rows: out.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /marketing/queue — every queue row, newest draft first.
app.get('/marketing/queue', async (req, res) => {
  try {
    const records = await mktRecords({ force: req.query.refresh === '1' });
    mktMaybeAutoRun(records);
    res.json({ records, autoDrafting: mktAutoBusy, runway: mktRunway(records), pinAutoApprove: MKT_PIN_AUTO_APPROVE });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /marketing/draft-pins { count } — draft a batch now (the Marketing screen's button).
app.post('/marketing/draft-pins', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized — visit /auth' });
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on server.' });
  const b = req.body || {};
  const count = Math.max(1, Math.min(10, parseInt(b.count || 5, 10) || 5));
  const opts = { mode: b.mode === 'surprise' ? 'surprise' : 'auto' };
  if (typeof b.theme === 'string') { if (b.theme && !mktTheme(b.theme)) return res.status(400).json({ error: 'unknown theme: ' + b.theme }); opts.theme = b.theme; }
  if (Array.isArray(b.skus)) opts.skus = b.skus.map(String).slice(0, 10);
  if (Array.isArray(b.channels)) opts.channels = b.channels;
  // One batch at a time — the weekly run and the button would otherwise draft the same pieces.
  if (mktAutoBusy) return res.status(409).json({ error: 'Posts are already being drafted — check back in a minute.' });
  mktAutoBusy = true;
  try { res.json({ success: true, ...(await mktDraftBatch(opts.skus ? opts.skus.length : count, opts)) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
  finally { mktAutoBusy = false; }
});

// GET /marketing/plan — what the "Plan posts" section needs: the seasonal calendar with counts,
// every in-stock piece with its themes and per-channel history, and the themes Patti can pick.
app.get('/marketing/plan', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized — visit /auth' });
  try {
    const [queue, products] = await Promise.all([mktRecords(), mktShopifyCandidates()]);
    const hist = mktHistory(queue), now = Date.now();
    const pieces = products.map(p => {
      const sku = String((p.variants.nodes[0] || {}).sku || '').trim(), img = mktPickImage(p), tags = mktThemeText(p);
      if (!sku || !img || !p.onlineStoreUrl) return null;
      const channels = {};
      for (const ch of MKT_CHANNELS) {
        const x = (hist[sku] || {})[ch];
        channels[ch] = { posts: x ? x.posts.length : 0, lastPosted: x && x.posts[0] ? x.posts[0]['Status changed'] : null, open: !!(x && x.open), due: mktDue(x, ch, p, now) };
      }
      return { sku, title: p.title, type: p.productType || '', image: img.url, url: p.onlineStoreUrl, themes: MKT_ALL_THEMES.filter(t => t.tags.test(tags)).map(t => t.name), channels, everPosted: mktEverPosted(hist, sku) };
    }).filter(Boolean);
    const calendar = mktCalendar(new Date()).map(c => {
      const mine = pieces.filter(x => x.themes.includes(c.name));
      return { ...c, pieces: mine.length, neverPosted: mine.filter(x => !x.everPosted).length, due: mine.filter(x => x.everPosted && Object.values(x.channels).some(ch => ch.due)).length };
    });
    const focus = mktFocus();
    res.json({ calendar, focus: focus ? { theme: focus.theme, until: focus.until, cooldownDays: MKT_FOCUS.cooldownDays || null } : null, themes: MKT_ALL_THEMES.map(t => t.name), cooldownDays: MKT_COOLDOWN_MS / MKT_DAY_MS, cooldownByChannel: MKT_COOLDOWN_DAYS, pieces });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /marketing/queue/:id { fields } — edit a draft or move it along Draft → Approved → Posted / Skipped.
app.patch('/marketing/queue/:id', async (req, res) => {
  const src = (req.body && req.body.fields) || {};
  const fields = {};
  for (const k of MKT_EDITABLE_FIELDS) if (k in src) fields[k] = src[k];
  if (!Object.keys(fields).length) return res.status(400).json({ error: 'no editable fields given' });
  if ('Status' in fields) {
    if (!MKT_STATUSES.includes(fields['Status'])) return res.status(400).json({ error: 'unknown Status: ' + fields['Status'] });
    fields['Status changed'] = new Date().toISOString();
  }
  try {
    // Approving books the channel's next free daily slot unless a time came with it ("Post now"
    // sends the current time). Leaving Approved clears the slot.
    if (fields['Status'] === 'Approved' && !fields['Scheduled for']) {
      const records = await mktRecords();
      const rec = records.find(r => r.id === req.params.id);
      fields['Scheduled for'] = mktNextSlot(mktChannel(rec && rec.fields), records.filter(r => r.id !== req.params.id)).toISOString();
    } else if ('Status' in fields && fields['Status'] !== 'Approved') fields['Scheduled for'] = null;
    const data = await airtableReq(`${AT_MARKETING_TBL}/${req.params.id}`, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
    mktCacheUpsert([data]);
    // Approving is the go-ahead: once its channel is connected the post goes out by itself.
    if (data.fields['Status'] === 'Approved' && mktIsDue(data.fields) && mktChannelReady(mktChannel(data.fields))) mktPostPin(req.params.id);
    // Otherwise brand the photo now, so it's ready (and previewable) before its slot.
    else if (data.fields['Status'] === 'Approved') mktBrandRow(data.fields).catch(() => {});
    if ((data.fields['Status'] === 'Draft' || data.fields['Status'] === 'Approved') && cutWanted(data.fields)) cutForRow(data.fields);
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /marketing/queue/:id/post — retry posting an approved row after an error.
app.post('/marketing/queue/:id/post', async (req, res) => {
  const rec = (await mktRecords().catch(() => [])).find(r => r.id === req.params.id);
  const channel = mktChannel(rec && rec.fields);
  if (!mktChannelReady(channel)) return res.status(409).json({ error: `${channel} is not connected yet.` });
  mktPostPin(req.params.id);
  res.status(202).json({ success: true, posting: true });
});

// ── Pinterest connection (phase 2) ────────────────────────────
// OAuth once at /pinterest-auth. Pinterest rotates refresh tokens, so a one-time paste
// into Render (the Shopify/Drive pattern) would go stale. The tokens are saved instead
// in the Airtable "Server State" table, AES-256-GCM encrypted with a key derived from
// PINTEREST_APP_SECRET, so they survive restarts and are unreadable in Airtable.
const PINTEREST_APP_ID     = process.env.PINTEREST_APP_ID;
const PINTEREST_APP_SECRET = process.env.PINTEREST_APP_SECRET;
// Trial-access apps may only be allowed to write to Pinterest's sandbox; set
// PINTEREST_API_BASE=https://api-sandbox.pinterest.com/v5 in Render to test there.
const PINTEREST_API_BASE = (process.env.PINTEREST_API_BASE || 'https://api.pinterest.com/v5').replace(/\/$/, '');
const PINTEREST_SCOPES = 'boards:read,boards:write,pins:read,pins:write,user_accounts:read';
// Testing (e.g. a Sandbox token while the app is on Trial access): an access token generated in
// Pinterest's developer portal can be set as PINTEREST_ACCESS_TOKEN. When set it wins over the
// saved OAuth connection and is used as is (no refresh, nothing saved); a token only works in
// its own environment, so pair a Sandbox token with the sandbox PINTEREST_API_BASE. Remove it
// to go back to the /pinterest-auth connection.
// Tokens pasted into Render often carry a line break, spaces or a leading "Bearer", which Node
// rejects in a header ("Invalid character in header content"); keep only the token itself.
const PINTEREST_ACCESS_TOKEN = (process.env.PINTEREST_ACCESS_TOKEN || '').replace(/^\s*bearer\s+/i, '').replace(/\s+/g, '') || undefined;
// While a test token handles the API calls, /pinterest-auth still exchanges its code with the live
// API, so the saved connection is a real one that takes over as soon as the token is removed.
const PINTEREST_OAUTH_BASE = PINTEREST_ACCESS_TOKEN ? 'https://api.pinterest.com/v5' : PINTEREST_API_BASE;
const AT_STATE_TBL = 'tbljykqkWi9metp4c';
const PIN_STATE_KEY = 'pinterest_auth';
const pinAuth = { loaded: false, accessToken: null, refreshToken: null, expiresAt: 0, username: null };
const pinOauthStates = new Map(); // state → issued-at, for CSRF protection on the callback

// AES-256-GCM for connection tokens saved in Server State (Pinterest and Meta each use a key
// derived from their own app secret).
function stateEncrypt(obj, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return 'enc:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function stateDecrypt(s, key) {
  const b = Buffer.from(String(s).replace(/^enc:/, ''), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
}
function pinCipherKey() { return crypto.createHash('sha256').update('eb-pinterest-auth:' + PINTEREST_APP_SECRET).digest(); }
function pinEncrypt(obj) { return stateEncrypt(obj, pinCipherKey()); }
function pinDecrypt(s) { return stateDecrypt(s, pinCipherKey()); }
function pinOauthConnected() { return !!(PINTEREST_APP_SECRET && (pinAuth.refreshToken || pinAuth.accessToken)); }
function pinConnected() { return pinOauthConnected() || !!PINTEREST_ACCESS_TOKEN; }

async function pinLoadAuth() {
  if (pinAuth.loaded || !PINTEREST_APP_SECRET) return;
  const data = await airtableReq(`${AT_STATE_TBL}?maxRecords=1&filterByFormula=${encodeURIComponent(`{Key}='${PIN_STATE_KEY}'`)}`, { source: 'pinterest:load' });
  const rec = (data.records || [])[0];
  if (rec && rec.fields['Value']) {
    try { Object.assign(pinAuth, pinDecrypt(rec.fields['Value'])); }
    catch (e) { console.warn('Pinterest: saved connection could not be decrypted (app secret changed?) — reconnect at /pinterest-auth'); }
  }
  pinAuth.loaded = true;
}
async function pinSaveAuth() {
  const { accessToken, refreshToken, expiresAt, username } = pinAuth;
  await airtableReq(AT_STATE_TBL, { method: 'PATCH', source: 'pinterest:save', body: JSON.stringify({
    performUpsert: { fieldsToMergeOn: ['Key'] },
    records: [{ fields: { 'Key': PIN_STATE_KEY, 'Value': pinEncrypt({ accessToken, refreshToken, expiresAt, username }), 'Updated': new Date().toISOString() } }]
  }) });
}
async function pinTokenRequest(params) {
  const r = await fetch(`${PINTEREST_OAUTH_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Authorization': 'Basic ' + Buffer.from(`${PINTEREST_APP_ID}:${PINTEREST_APP_SECRET}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('Pinterest token error: ' + (d.message || JSON.stringify(d)));
  pinAuth.accessToken = d.access_token;
  if (d.refresh_token) pinAuth.refreshToken = d.refresh_token;
  pinAuth.expiresAt = Date.now() + (d.expires_in || 2592000) * 1000;
}
// A valid access token, refreshed when it's within a day of expiring.
async function pinAccessToken() {
  await pinLoadAuth();
  if (PINTEREST_ACCESS_TOKEN) return PINTEREST_ACCESS_TOKEN;
  if (!pinConnected()) throw new Error('Pinterest is not connected — visit /pinterest-auth');
  if (!pinAuth.accessToken || Date.now() > pinAuth.expiresAt - 24 * 60 * 60 * 1000) {
    // One refresh at a time: Pinterest replaces the refresh token, so two at once could save the old one.
    if (!pinRefreshing) pinRefreshing = (async () => {
      await pinTokenRequest({ grant_type: 'refresh_token', refresh_token: pinAuth.refreshToken });
      await pinSaveAuth();
    })().finally(() => { pinRefreshing = null; });
    await pinRefreshing;
  }
  return pinAuth.accessToken;
}
let pinRefreshing = null;
async function pinApi(path, opts = {}) {
  const r = await fetch(PINTEREST_API_BASE + path, {
    method: opts.method || 'GET',
    headers: { 'Authorization': 'Bearer ' + await pinAccessToken(), 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const d = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Pinterest ${opts.method || 'GET'} ${path} failed (${r.status}): ${d.message || JSON.stringify(d)}`);
  return d;
}

const PIN_PAGE = (title, body) => `<html><head><meta charset="utf-8"><link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display&family=Poppins:wght@300;400;500&display=swap" rel="stylesheet"><style>body{font-family:'Poppins',system-ui,sans-serif;background:#fbfaf9;color:#2b2622;padding:48px 40px;max-width:560px;margin:0 auto;line-height:1.7}h2{font-family:'DM Serif Display',Georgia,serif;font-weight:400;color:#bb8588;font-size:28px;margin-bottom:10px}p{color:#5b5248;font-size:14px}</style></head><body><h2>${title}</h2>${body}</body></html>`;

app.get('/pinterest-auth', (req, res) => {
  if (!PINTEREST_APP_ID || !PINTEREST_APP_SECRET) return res.status(500).send(PIN_PAGE('Pinterest isn’t set up yet', '<p>Add PINTEREST_APP_ID and PINTEREST_APP_SECRET to the server’s environment in Render, then try again.</p>'));
  const state = crypto.randomBytes(16).toString('hex');
  oauthIssue(pinOauthStates, state);
  const authUrl = 'https://www.pinterest.com/oauth/?client_id=' + encodeURIComponent(PINTEREST_APP_ID)
    + '&redirect_uri=' + encodeURIComponent(`${SERVER_URL}/pinterest-auth/callback`)
    + '&response_type=code&scope=' + encodeURIComponent(PINTEREST_SCOPES) + '&state=' + state;
  res.redirect(authUrl);
});

app.get('/pinterest-auth/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.status(400).send(PIN_PAGE('Pinterest didn’t connect', `<p>Pinterest said: ${String(error).replace(/[<>&]/g, '')}. Close this tab and try Connect Pinterest again.</p>`));
  const issued = pinOauthStates.get(state);
  pinOauthStates.delete(state);
  if (!issued || Date.now() - issued > 15 * 60 * 1000) return res.status(400).send(PIN_PAGE('Link expired', '<p>This connect link is old or was already used. Close this tab and tap Connect Pinterest again.</p>'));
  try {
    await pinTokenRequest({ grant_type: 'authorization_code', code, redirect_uri: `${SERVER_URL}/pinterest-auth/callback`, continuous_refresh: 'true' });
    pinAuth.loaded = true;
    const me = await pinApi('/user_account');
    pinAuth.username = me.username || null;
    await pinSaveAuth();
    console.log(`✓ Pinterest connected as @${pinAuth.username}`);
    // Pins approved while Pinterest wasn't connected go out now.
    mktRecords().then(records => mktPostPending(records)).catch(e => console.warn('marketing: posting approved pins failed —', e.message));
    res.send(PIN_PAGE('✓ Pinterest connected', `<p>EB Master can now post approved pins to <strong>@${pinAuth.username || 'your account'}</strong>. This stays connected across server restarts — nothing to copy into Render.</p><p>You can close this tab and return to the Studio.</p>`));
  } catch (e) { res.status(500).send(PIN_PAGE('Pinterest didn’t connect', `<p>${String(e.message).replace(/[<>&]/g, '')}</p>`)); }
});

// GET /pinterest/status — what the Marketing screen shows about the connection.
app.get('/pinterest/status', async (req, res) => {
  try { await pinLoadAuth(); } catch (e) { /* Airtable hiccup: report what we know */ }
  const tokenOnly = !!PINTEREST_ACCESS_TOKEN;
  // A portal token has no saved username; look it up once (needs user_accounts:read).
  if (tokenOnly && !pinAuth.username) { try { pinAuth.username = (await pinApi('/user_account')).username || null; } catch (e) { /* scope missing: show without a name */ } }
  res.json({ configured: !!(PINTEREST_APP_ID && PINTEREST_APP_SECRET) || !!PINTEREST_ACCESS_TOKEN, connected: pinConnected(), username: pinAuth.username, sandbox: /sandbox/.test(PINTEREST_API_BASE), testToken: tokenOnly });
});

// Boards are created the first time a pin needs them, so the profile never shows empty boards.
const PIN_BOARD_DESCRIPTION = name => `${name}: handcrafted, one-of-a-kind faux floral arrangements by Eternal Blooms by Patti. Florals that bloom forever.`;
let pinBoards = null; // name (lowercase) → board id
async function pinLoadBoards() {
  pinBoards = new Map(); let bookmark = null;
  do {
    const d = await pinApi('/boards?page_size=100' + (bookmark ? '&bookmark=' + encodeURIComponent(bookmark) : ''));
    for (const b of (d.items || [])) pinBoards.set(String(b.name).toLowerCase(), b.id);
    bookmark = d.bookmark || null;
  } while (bookmark);
}
async function pinCreateBoard(name) {
  const b = await pinApi('/boards', { method: 'POST', body: { name, description: PIN_BOARD_DESCRIPTION(name), privacy: 'PUBLIC' } });
  pinBoards.set(String(name).toLowerCase(), b.id);
  return b.id;
}
// Boards found to be leftover Sandbox boards (Pinterest refuses real pins on them). Pins meant for
// one go to a real board with the same name, "&" spelled "and" (or "Collection" added), which is
// made the first time. In memory only: after a restart the first pin finds out again and retries.
const pinSandboxBoards = new Set();
const pinRealBoardName = name => / & /.test(name) ? name.replace(/ & /g, ' and ') : name + ' Collection';
async function pinBoardId(name) {
  if (pinSandboxBoards.has(String(name).toLowerCase())) name = pinRealBoardName(name);
  if (!pinBoards) await pinLoadBoards();
  const key = String(name).toLowerCase();
  if (!pinBoards.has(key)) {
    try {
      await pinCreateBoard(name);
    } catch (e) {
      // "You already have a board with this name": the list may be stale, so reload it. The
      // Sandbox lists only Sandbox boards but checks names against the real profile, so there a
      // test board gets its own name instead.
      if (/already have a board/i.test(e.message)) {
        await pinLoadBoards();
        if (pinBoards.has(key)) return pinBoards.get(key);
        if (/sandbox/.test(PINTEREST_API_BASE)) {
          const test = `${name} (sandbox)`;
          return pinBoards.get(test.toLowerCase()) || await pinCreateBoard(test);
        }
      }
      // A token without boards:write can't make boards: pin to an existing one rather than fail.
      const fallback = pinBoards.get('everyday faux florals') || pinBoards.values().next().value;
      if (!fallback) throw e;
      console.warn(`Pinterest: couldn't create board "${name}" (${e.message}) — pinning to an existing board instead`);
      return fallback;
    }
  }
  return pinBoards.get(key);
}

// Upload a Shopify video to Pinterest and wait until it's processed. The MP4 is streamed
// straight from Shopify's CDN into Pinterest's upload target (same form-data pattern as
// /shopify-add-video), so memory stays flat whatever the file size.
async function pinUploadVideo(videoUrl) {
  const reg = await pinApi('/media', { method: 'POST', body: { media_type: 'video' } });
  const vres = await fetch(videoUrl, { timeout: FETCH_VIDEO_TIMEOUT_MS });
  if (!vres.ok) throw new Error('Video download from Shopify failed: ' + vres.status);
  if (!Number(vres.headers.get('content-length'))) throw new Error('Shopify did not report the video size');
  const form = new FormData();
  for (const [k, v] of Object.entries(reg.upload_parameters || {})) form.append(k, v);
  form.append('file', vres.body, { knownLength: Number(vres.headers.get('content-length')), contentType: 'video/mp4', filename: 'pin.mp4' });
  await new Promise((resolve, reject) => {
    form.submit(reg.upload_url, (err, up) => {
      if (err) return reject(err);
      let errText = '';
      up.on('data', c => { if (up.statusCode >= 300 && errText.length < 300) errText += c.toString(); });
      up.on('end', () => up.statusCode < 300 ? resolve() : reject(new Error(`Pinterest video upload failed (${up.statusCode}): ${errText.slice(0, 300)}`)));
      up.on('error', reject);
    });
  });
  for (let i = 0; i < 60; i++) { // up to ~5 minutes
    await new Promise(r => setTimeout(r, 5000));
    const m = await pinApi('/media/' + reg.media_id);
    if (m.status === 'succeeded') return reg.media_id;
    if (m.status === 'failed') throw new Error('Pinterest could not process the video');
  }
  throw new Error('Pinterest is still processing the video — tap Retry in a few minutes');
}

// ── Meta connection: the Facebook Page and its linked Instagram business account ──
// OAuth once at /meta-auth. The long-lived user token is exchanged for the Page's own token,
// which doesn't expire, so unlike Pinterest there's nothing to refresh. Saved the same way:
// encrypted in the Airtable "Server State" table with a key derived from META_APP_SECRET.
const META_APP_ID     = process.env.META_APP_ID;
const META_APP_SECRET = process.env.META_APP_SECRET;
const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v23.0'; // watched by /health/deadlines
const META_GRAPH       = 'https://graph.facebook.com/' + META_GRAPH_VERSION;
const META_GRAPH_VIDEO = META_GRAPH.replace('//graph.', '//graph-video.');
const META_SCOPES = 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish,business_management';
// The app uses Facebook Login for Business, which logs in with a saved configuration (made in the
// app's Facebook Login for Business → Configurations, with the permissions above) rather than a
// scope list. When META_CONFIG_ID is set the connect link sends it instead of the scopes.
const META_CONFIG_ID = process.env.META_CONFIG_ID;
const META_STATE_KEY = 'meta_auth';
const metaAuth = { loaded: false, pageId: null, pageName: null, pageToken: null, igId: null, igUsername: null };
const metaOauthStates = new Map(); // state → issued-at, for CSRF protection on the callback

function metaCipherKey() { return crypto.createHash('sha256').update('eb-meta-auth:' + META_APP_SECRET).digest(); }
function metaConnected() { return !!(META_APP_SECRET && metaAuth.pageToken); }
async function metaLoadAuth() {
  if (metaAuth.loaded || !META_APP_SECRET) return;
  const data = await airtableReq(`${AT_STATE_TBL}?maxRecords=1&filterByFormula=${encodeURIComponent(`{Key}='${META_STATE_KEY}'`)}`, { source: 'meta:load' });
  const rec = (data.records || [])[0];
  if (rec && rec.fields['Value']) {
    try { Object.assign(metaAuth, stateDecrypt(rec.fields['Value'], metaCipherKey())); }
    catch (e) { console.warn('Meta: saved connection could not be decrypted (app secret changed?) — reconnect at /meta-auth'); }
  }
  metaAuth.loaded = true;
}
async function metaSaveAuth() {
  const { pageId, pageName, pageToken, igId, igUsername } = metaAuth;
  await airtableReq(AT_STATE_TBL, { method: 'PATCH', source: 'meta:save', body: JSON.stringify({
    performUpsert: { fieldsToMergeOn: ['Key'] },
    records: [{ fields: { 'Key': META_STATE_KEY, 'Value': stateEncrypt({ pageId, pageName, pageToken, igId, igUsername }, metaCipherKey()), 'Updated': new Date().toISOString() } }]
  }) });
}
// Graph API call. GET params go in the query string, POST params form-encoded. Video uploads
// to a Page go to the graph-video host.
async function metaApi(path, { method = 'GET', params = {}, video = false } = {}) {
  const url = (video ? META_GRAPH_VIDEO : META_GRAPH) + path, qs = new URLSearchParams(params);
  const r = method === 'GET' ? await fetch(url + '?' + qs)
    : await fetch(url, { method, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: qs });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(`Meta ${method} ${path} failed (${r.status}): ${(d.error && d.error.message) || JSON.stringify(d)}`);
  return d;
}

app.get('/meta-auth', (req, res) => {
  if (!META_APP_ID || !META_APP_SECRET) return res.status(500).send(PIN_PAGE('Facebook & Instagram aren’t set up yet', '<p>Add META_APP_ID and META_APP_SECRET to the server’s environment in Render, then try again.</p>'));
  const state = crypto.randomBytes(16).toString('hex');
  oauthIssue(metaOauthStates, state);
  res.redirect(META_GRAPH.replace('//graph.', '//www.') + '/dialog/oauth?client_id=' + encodeURIComponent(META_APP_ID)
    + '&redirect_uri=' + encodeURIComponent(`${SERVER_URL}/meta-auth/callback`)
    + '&response_type=code' + (META_CONFIG_ID ? '&config_id=' + encodeURIComponent(META_CONFIG_ID) : '&scope=' + encodeURIComponent(META_SCOPES))
    + '&state=' + state);
});

app.get('/meta-auth/callback', async (req, res) => {
  const { code, state, error_description } = req.query;
  if (!code) return res.status(400).send(PIN_PAGE('Facebook didn’t connect', `<p>${String(error_description || 'No authorization code came back.').replace(/[<>&]/g, '')} Close this tab and try Connect Facebook & Instagram again.</p>`));
  const issued = metaOauthStates.get(state);
  metaOauthStates.delete(state);
  if (!issued || Date.now() - issued > 15 * 60 * 1000) return res.status(400).send(PIN_PAGE('Link expired', '<p>This connect link is old or was already used. Close this tab and tap Connect Facebook & Instagram again.</p>'));
  try {
    const redirect_uri = `${SERVER_URL}/meta-auth/callback`;
    const short = await metaApi('/oauth/access_token', { params: { client_id: META_APP_ID, client_secret: META_APP_SECRET, redirect_uri, code } });
    const long = await metaApi('/oauth/access_token', { params: { grant_type: 'fb_exchange_token', client_id: META_APP_ID, client_secret: META_APP_SECRET, fb_exchange_token: short.access_token } });
    const pages = (await metaApi('/me/accounts', { params: { fields: 'id,name,access_token,instagram_business_account{id,username}', access_token: long.access_token } })).data || [];
    // META_PAGE_ID picks the Page when the account manages several; otherwise the one with Instagram.
    const page = pages.find(p => p.id === process.env.META_PAGE_ID) || pages.find(p => p.instagram_business_account) || pages[0];
    if (!page) throw new Error('No Facebook Page came back. Connect again and tick the Eternal Blooms Page when Facebook asks which Pages to share.');
    const ig = page.instagram_business_account || {};
    Object.assign(metaAuth, { loaded: true, pageId: page.id, pageName: page.name, pageToken: page.access_token, igId: ig.id || null, igUsername: ig.username || null });
    await metaSaveAuth();
    console.log(`✓ Meta connected: Page "${page.name}"` + (ig.id ? `, Instagram @${ig.username}` : ' (no Instagram account linked)'));
    // Posts approved while Facebook & Instagram weren't connected go out now.
    mktRecords().then(records => mktPostPending(records)).catch(e => console.warn('marketing: posting approved posts failed —', e.message));
    res.send(PIN_PAGE('✓ Facebook & Instagram connected', `<p>EB Master can now post approved posts to the Facebook Page <strong>${String(page.name).replace(/[<>&]/g, '')}</strong>`
      + (ig.id ? ` and Instagram <strong>@${String(ig.username).replace(/[<>&]/g, '')}</strong>.` : '. <strong>No Instagram account is linked to this Page</strong> — link it in the Page’s settings, then connect again.')
      + ' This stays connected across server restarts — nothing to copy into Render.</p><p>You can close this tab and return to the Studio.</p>'));
  } catch (e) { res.status(500).send(PIN_PAGE('Facebook didn’t connect', `<p>${String(e.message).replace(/[<>&]/g, '')}</p>`)); }
});

// GET /meta/status — what the Marketing screen shows about the Facebook & Instagram connection.
app.get('/meta/status', async (req, res) => {
  try { await metaLoadAuth(); } catch (e) { /* Airtable hiccup: report what we know */ }
  // Instagram captions say "link in bio", so show where that link goes.
  let igWebsite = null;
  if (metaConnected() && metaAuth.igId) igWebsite = (await metaApi('/' + metaAuth.igId, { params: { fields: 'website', access_token: metaAuth.pageToken } }).catch(() => ({}))).website || null;
  res.json({ configured: !!(META_APP_ID && META_APP_SECRET), connected: metaConnected(), pageName: metaAuth.pageName, igUsername: metaAuth.igUsername, instagram: !!metaAuth.igId, igWebsite });
});

// ── Logo on posted photos ──
// Every photo that goes out carries the white Eternal Blooms logo. Some listing photos already
// have it, so per queue row the Logo field decides: blank/Auto = Claude looks at the photo and
// the logo is added only when it isn't there yet; "Add logo" always adds it; "Already has logo"
// posts the photo untouched. Videos post exactly as they are on Shopify.
// Branded copies are made with ffmpeg and kept on this server's disk; the channels fetch them from
// /marketing/media/<file> while posting (the Shopify app has no write_files scope). The disk is
// wiped on restart, so a missing copy is simply made again. Copies are named by a hash of their
// source, so a piece's photo is made once and shared by all three channels.
const fs = require('fs'), path = require('path'), os = require('os');
const { spawn } = require('child_process');
const FFMPEG_PATH = (() => { try { return require('@ffmpeg-installer/ffmpeg').path; } catch (e) { return null; } })();
const BRAND_LOGO = path.join(__dirname, 'assets', 'logo-white.png');
const BRAND_DIR = path.join(os.tmpdir(), 'eb-branded');
const BRAND_VERSION = 1; // bump when the placement changes so old copies are remade
const BRAND_KEEP_MS = 3 * MKT_DAY_MS;
// Logo width as a share of the photo, and where its bottom edge sits as a share of the height.
const BRAND_PLACE = { w: 0.8, bottom: 0.97 };
const BRAND_LOGO_SIZE = (() => { try { const b = fs.readFileSync(BRAND_LOGO); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; } catch (e) { return null; } })();
fs.mkdirSync(BRAND_DIR, { recursive: true });

// Runs ffmpeg; resolves with its log. allowFail resolves on a non-zero exit too (ffmpeg -i
// with no output "fails" but prints the size we want).
function ffmpeg(args, { allowFail = false, timeoutMs = 5 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!FFMPEG_PATH) return reject(new Error('ffmpeg is not installed on the server'));
    const p = spawn(FFMPEG_PATH, ['-hide_banner', '-y', ...args]);
    let log = '';
    p.stderr.on('data', c => { log += c; if (log.length > 40000) log = log.slice(-20000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', code => {
      clearTimeout(timer);
      if (code === 0 || allowFail) return resolve(log);
      reject(new Error('ffmpeg failed: ' + log.trim().split('\n').slice(-2).join(' ').slice(0, 300)));
    });
  });
}
async function brandProbe(file) {
  const log = await ffmpeg(['-i', file], { allowFail: true });
  const size = log.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
  if (!size) throw new Error('could not read the photo size');
  return { w: +size[1], h: +size[2] };
}
async function brandDownload(url, file) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download failed (${r.status})`);
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    r.body.on('error', reject); out.on('error', reject); out.on('finish', resolve);
    r.body.pipe(out);
  });
}

// Does the photo already carry the logo? Claude looks at a small copy and answers yes/no.
async function brandHasLogo(frame) {
  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const content = [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: fs.readFileSync(frame).toString('base64') } },
    { type: 'text', text: 'This is a product photo. The Eternal Blooms logo is a line drawing of a magnolia flower beside the words "Eternal Blooms" in flowing script, usually white, often across the lower part of the picture. Is that logo, or the words "Eternal Blooms" as a watermark, visible in this image? Answer only YES or NO.' }
  ];
  const r = await fetch(CLAUDE_URL, {
    method: 'POST',
    headers: claudeHeaders(ANTHROPIC_API_KEY, CLAUDE_FAST_MODEL),
    body: claudeBody({ model: CLAUDE_FAST_MODEL, maxTokens: 1500, messages: [{ role: 'user', content }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || 'Anthropic API error');
  return /^\s*yes/i.test(claudeReplyText(data));
}

// The ffmpeg filter that lays the logo (with a soft shadow for light backgrounds) over a photo
// of the given size.
function brandFilter({ w, h }) {
  const lw = Math.round(w * BRAND_PLACE.w / 2) * 2, lh = Math.round(lw * BRAND_LOGO_SIZE.h / BRAND_LOGO_SIZE.w / 2) * 2;
  const x = Math.round((w - lw) / 2), y = Math.round(h * BRAND_PLACE.bottom - lh);
  const off = Math.max(2, Math.round(w * 0.003)), blur = Math.max(2, Math.round(lh * 0.06));
  return `[1:v]scale=${lw}:${lh},split[lg][lgs];[lgs]colorchannelmixer=rr=0:gg=0:bb=0:aa=0.5,boxblur=${blur}:2[sh];` +
    `[0:v][sh]overlay=${x + off}:${y + off}[b];[b][lg]overlay=${x}:${y}[v]`;
}

const brandSeen = new Map();   // source URL → true when it already carries the logo
const brandJobs = new Map();   // copy file name → in-flight promise, so 3 channels share one job
const brandFailed = new Map(); // copy file name → { error, at }: don't retry a failure on every poll
let brandQueue = Promise.resolve(); // one job at a time: the Render instance is small
const brandName = src => crypto.createHash('sha256').update(`${BRAND_VERSION}|image|${src}`).digest('hex').slice(0, 32) + '.jpg';
const brandUrl = name => `${SERVER_URL}/marketing/media/${name}`;

// The URL to post for a photo: the branded copy, or the source itself.
// Resolves to { url, logo: 'added' | 'already' | 'kept' }.
async function brandMedia(src, mode) {
  if (!src || mode === 'Already has logo') return { url: src, logo: 'kept' };
  const name = brandName(src), file = path.join(BRAND_DIR, name);
  if (fs.existsSync(file)) return { url: brandUrl(name), logo: 'added' };
  if (mode !== 'Add logo' && brandSeen.get(src)) return { url: src, logo: 'already' };
  const failed = brandFailed.get(name);
  if (failed && Date.now() - failed.at < 10 * 60 * 1000) throw new Error(failed.error);
  if (!brandJobs.has(name)) {
    const job = brandQueue.then(() => brandMake(src, mode, name, file));
    brandQueue = job.catch(() => {});
    brandJobs.set(name, job);
    job.catch(e => brandFailed.set(name, { error: e.message, at: Date.now() })).finally(() => brandJobs.delete(name));
  }
  return brandJobs.get(name);
}
async function brandMake(src, mode, name, file) {
  if (!BRAND_LOGO_SIZE) throw new Error('logo file is missing on the server');
  const tag = crypto.randomBytes(6).toString('hex');
  const input = path.join(BRAND_DIR, `in-${tag}.jpg`), tmp = path.join(BRAND_DIR, `out-${tag}.jpg`), frame = path.join(BRAND_DIR, `fr-${tag}.jpg`);
  try {
    await brandDownload(src, input);
    const size = await brandProbe(input);
    if (mode !== 'Add logo') {
      if (!brandSeen.has(src)) {
        await ffmpeg(['-i', input, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '4', frame]);
        brandSeen.set(src, await brandHasLogo(frame));
      }
      if (brandSeen.get(src)) return { url: src, logo: 'already' };
    }
    await ffmpeg(['-i', input, '-i', BRAND_LOGO, '-filter_complex', brandFilter(size), '-map', '[v]', '-frames:v', '1', '-q:v', '2', tmp]);
    fs.renameSync(tmp, file);
    console.log(`branding: photo logo added (${name})`);
    return { url: brandUrl(name), logo: 'added' };
  } finally {
    for (const f of [input, tmp, frame]) fs.rm(f, { force: true }, () => {});
  }
}

// ── Pinterest pin design (2026-12-26) ──
// Plain product photos got 96 views and no saves from 74 pins in December. Pins that do well are
// tall (2:3) with a short headline, so a Pinterest photo pin now posts as a designed 1000×1500
// image: the photo fills the top, and a deep-sage band below carries the row's "Pin text"
// headline (DM Serif Display, the shop's heading font) and the white logo. A row with no Pin text
// (drafted before this) gets the band with the logo only. PIN_DESIGN=off on Render posts the
// plain photo again, logo per the Logo setting. Fonts are Google Fonts (OFL) in assets/fonts.
const PIN_DESIGN = process.env.PIN_DESIGN !== 'off';
const PIN_W = 1000, PIN_H = 1500, PIN_BAND = 330;
const PIN_BAND_COLOR = '0x394a31'; // brand secondaryGreen 800
const PIN_RULE_COLOR = '0xcca0a1'; // brand primaryRose 400, a thin line above the band
const PIN_FONT = path.join(__dirname, 'assets', 'fonts', 'DMSerifDisplay-Regular.ttf');
const PIN_DESIGN_VERSION = 1; // bump when the layout changes so old copies are remade
// Pin text as printed: one line, no end punctuation, at most 30 characters on a word boundary.
function pinTextClean(t) {
  let s = String(t || '').replace(/\s+/g, ' ').replace(/[.!,;:]+$/, '').trim();
  if (s.length > 30) s = s.slice(0, 31).replace(/\s+\S*$/, '').trim();
  // A cut headline must not end on a joining word ("Snowman Door Frame Swag For").
  while (/\s(for|with|and|&|of|the|a|an|to|in|on|your|by)$/i.test(s)) s = s.replace(/\s+\S+$/, '');
  return s;
}
// The headline split into at most 2 lines of similar length, with a font size that fits.
function pinTextLines(t) {
  const words = pinTextClean(t).split(' ').filter(Boolean);
  if (!words.length) return { lines: [], size: 0 };
  const one = words.join(' ');
  if (one.length <= 18) return { lines: [one], size: 84 };
  let best = null;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' '), b = words.slice(i).join(' ');
    const worst = Math.max(a.length, b.length);
    if (!best || worst < best.worst) best = { lines: [a, b], worst };
  }
  const worst = best ? best.worst : one.length;
  return { lines: best ? best.lines : [one], size: worst <= 17 ? 76 : worst <= 21 ? 66 : 58 };
}
// A path inside an ffmpeg filter option: forward slashes, with ":" and "'" escaped.
const ffPath = p => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
function pinDesignFilter(lineFiles, size) {
  const photoH = PIN_H - PIN_BAND;
  const lw = 380, lh = Math.round(lw * BRAND_LOGO_SIZE.h / BRAND_LOGO_SIZE.w / 2) * 2;
  const lineH = Math.round(size * 1.12);
  const textH = lineFiles.length * lineH;
  const gap = lineFiles.length ? 28 : 0;
  const top = photoH + Math.round((PIN_BAND - textH - gap - lh) / 2);
  let g = `[0:v]scale=${PIN_W}:${photoH}:force_original_aspect_ratio=increase,crop=${PIN_W}:${photoH},setsar=1,` +
    `pad=${PIN_W}:${PIN_H}:0:0:color=${PIN_BAND_COLOR},drawbox=x=0:y=${photoH}:w=${PIN_W}:h=6:color=${PIN_RULE_COLOR}:t=fill`;
  lineFiles.forEach((file, i) => {
    g += `,drawtext=fontfile='${ffPath(PIN_FONT)}':textfile='${ffPath(file)}':fontsize=${size}:fontcolor=white:x=(w-text_w)/2:y=${top + i * lineH}`;
  });
  g += `[bg];[1:v]scale=${lw}:${lh}[lg];[bg][lg]overlay=${Math.round((PIN_W - lw) / 2)}:${top + textH + gap}[v]`;
  return g;
}
const pinDesignName = (src, text) => crypto.createHash('sha256').update(`${PIN_DESIGN_VERSION}|pin|${src}|${pinTextClean(text)}`).digest('hex').slice(0, 32) + '.jpg';
async function pinDesign(src, text) {
  const name = pinDesignName(src, text), file = path.join(BRAND_DIR, name);
  if (fs.existsSync(file)) return { url: brandUrl(name), logo: 'designed' };
  const failed = brandFailed.get(name);
  if (failed && Date.now() - failed.at < 10 * 60 * 1000) throw new Error(failed.error);
  if (!brandJobs.has(name)) {
    const job = brandQueue.then(() => pinDesignMake(src, text, file));
    brandQueue = job.catch(() => {});
    brandJobs.set(name, job);
    job.catch(e => brandFailed.set(name, { error: e.message, at: Date.now() })).finally(() => brandJobs.delete(name));
  }
  return brandJobs.get(name);
}
async function pinDesignMake(src, text, file) {
  if (!BRAND_LOGO_SIZE) throw new Error('logo file is missing on the server');
  if (!fs.existsSync(PIN_FONT)) throw new Error('pin font is missing on the server');
  const tag = crypto.randomBytes(6).toString('hex');
  const input = path.join(BRAND_DIR, `in-${tag}.jpg`), tmp = path.join(BRAND_DIR, `out-${tag}.jpg`);
  const { lines, size } = pinTextLines(text);
  const lineFiles = lines.map((l, i) => path.join(BRAND_DIR, `tx-${tag}-${i}.txt`));
  try {
    lines.forEach((l, i) => fs.writeFileSync(lineFiles[i], l));
    await brandDownload(src, input);
    await ffmpeg(['-i', input, '-i', BRAND_LOGO, '-filter_complex', pinDesignFilter(lineFiles, size), '-map', '[v]', '-frames:v', '1', '-q:v', '2', tmp]);
    fs.renameSync(tmp, file);
    console.log(`pin design: made ${path.basename(file)} ("${lines.join(' / ')}")`);
    return { url: brandUrl(path.basename(file)), logo: 'designed' };
  } finally {
    for (const f of [input, tmp, ...lineFiles]) fs.rm(f, { force: true }, () => {});
  }
}

// The photo a queue row should post with, per its Logo setting. A branding failure never blocks
// a post: the photo goes out as it is and the reason comes back as a note. Pinterest photo pins
// get the designed pin image instead (above), which carries the logo in its band.
async function mktBrandRow(f) {
  const notes = [];
  if (PIN_DESIGN && mktChannel(f) === 'Pinterest' && !(f['Media'] === 'Video' && f['Video URL']) && f['Image URL']) {
    const pin = await pinDesign(f['Image URL'], f['Pin text'])
      .catch(e => { notes.push(`Pin posted as the plain photo: the pin design failed (${e.message})`); return null; });
    if (pin) return { image: pin.url, imageLogo: pin.logo, notes };
  }
  const image = await brandMedia(f['Image URL'], f['Logo'] || 'Auto')
    .catch(e => { notes.push(`Photo posted without the logo: ${e.message}`); return { url: f['Image URL'], logo: 'failed' }; });
  return { image: image.url, imageLogo: image.logo, notes };
}

// Old copies are deleted after a few days; the disk is small and copies are cheap to remake.
function brandCleanup() {
  fs.readdir(BRAND_DIR, (err, names) => {
    if (err) return;
    for (const n of names) fs.stat(path.join(BRAND_DIR, n), (e, st) => { if (!e && Date.now() - st.mtimeMs > BRAND_KEEP_MS) fs.rm(path.join(BRAND_DIR, n), { force: true }, () => {}); });
  });
}
brandCleanup();
setInterval(brandCleanup, 6 * 60 * 60 * 1000);

// GET /marketing/media/<file> — a branded photo or social video cut, fetched by
// Pinterest/Instagram/Facebook and shown in EB Master's preview.
app.get('/marketing/media/:name', (req, res) => {
  if (!/^[a-f0-9]{32}\.(jpg|mp4)$/.test(req.params.name)) return res.status(404).end();
  const file = path.join(BRAND_DIR, req.params.name);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.sendFile(file, { maxAge: '1d' });
});

// GET /marketing/brand/:id — the photo a row will post with. Starts the branding if needed and
// answers { status: 'working' } until it's done; EB Master polls for the preview.
app.get('/marketing/brand/:id', async (req, res) => {
  const rec = (await mktRecords().catch(() => [])).find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: 'queue row not found' });
  const job = mktBrandRow(rec.fields);
  const done = await Promise.race([job, new Promise(r => setTimeout(() => r(null), 1500))]);
  res.json(done ? { status: 'ready', ...done } : { status: 'working' });
});

// ── Social video cut ──
// Listing videos post as a 15-second social cut made to the rules Patti approved (2026-10-31;
// the recipe is in lib/social-cut.js). Making one needs far more memory and CPU than this
// instance has (it restarted the server, 2026-10-31), so a GitHub Action makes them every 30
// minutes (scripts/social-cut-worker.js): it asks /marketing/cut-jobs which videos need one and
// sends each cut back to /marketing/cut-upload, with the shared SOCIAL_CUT_KEY. The server keeps
// the cut on disk like the branded photos and saves it to the Drive folder "Video shorts
// optimized for Social Posting"; after a restart it is fetched back from Drive.
// Approved posts wait for their cut (up to CUT_MAX_WAIT_MS); a video with no usable footage, or
// Video version "Original video", posts the Shopify video as it is.
const { cutName } = require('./lib/social-cut');
const CUT_KEY = process.env.SOCIAL_CUT_KEY || '';
const CUT_DRIVE_FOLDER = process.env.SOCIAL_CUT_FOLDER_ID || '10Wsw5PbSjx3GT6_iVoZpa9ajGP0P4RXU';
const CUT_MAX_WAIT_MS = 3 * 60 * 60 * 1000;
const CUT_DRIVE_RECHECK_MS = 10 * 60 * 1000;
// The video maker is started as soon as a cut is wanted (cutKick) rather than left to GitHub's
// half-hourly schedule, which GitHub treats as best effort: runs came 3 to 7 hours apart
// (2026-11-01) and approved posts went out with the uncut video. Needs GITHUB_DISPATCH_TOKEN, a
// fine-grained token for this repository with Actions: read and write. The schedule stays as a
// backup; without the token only the schedule runs, as before.
const CUT_GH_TOKEN = process.env.GITHUB_DISPATCH_TOKEN || '';
const CUT_GH_REPO = process.env.GITHUB_REPO || 'roberthale65-cyber/eb-inventory-tool';
const CUT_KICK_GAP_MS = 5 * 60 * 1000; // a run already going queues one more; no need to ask more often
let cutKickedAt = 0, cutKickOk = false;
function cutKick(why) {
  if (!CUT_GH_TOKEN || !CUT_KEY || Date.now() - cutKickedAt < CUT_KICK_GAP_MS) return;
  cutKickedAt = Date.now();
  fetch(`https://api.github.com/repos/${CUT_GH_REPO}/actions/workflows/social-cuts.yml/dispatches`, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + CUT_GH_TOKEN, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'eb-shopify-server' },
    body: JSON.stringify({ ref: 'main' })
  }).then(async r => {
    cutKickOk = r.status === 204;
    if (cutKickOk) return console.log(`social cut: started the video maker (${why})`);
    cutKickedAt = Date.now() - CUT_KICK_GAP_MS + 60 * 60 * 1000; // a bad token: try again in an hour, not every 5 minutes
    console.warn(`social cut: could not start the video maker (GitHub ${r.status}) — ${(await r.text().catch(() => '')).slice(0, 200)}`);
  }).catch(e => { cutKickOk = false; console.warn('social cut: could not start the video maker —', e.message); });
}
// Says "started" only when GitHub accepted the last request (a rejected token falls back to the schedule).
const cutWaiting = () => cutKickOk
  ? 'waiting for the video maker, which has been started (a cut is usually ready within about 30 minutes)'
  : 'waiting for the video maker, which runs every 30 minutes';
const cutJobs = new Map();    // cut file name → { promise, stage }: fetching a saved cut from Drive
const cutFailed = new Map();  // cut file name → { error, at, final }: final = Claude's verdict on the footage
const cutDrive = new Map();   // cut file name → Drive file id
const cutChecked = new Map(); // cut file name → when Drive was last checked for it
const cutTries = new Map();   // cut file name → { count, error, at }: runs that failed and will try again
const CUT_MAX_TRIES = 3;
// Failures and retry counts are kept in Server State too: before (to 2026-11-01) a restart forgot
// them, and the video maker remade cuts Claude had already turned down — a paid call each time.
const CUT_STATE_KEY = 'social-cut-failures';
let cutStateLoading = null, cutStateLoaded = false;
const CUT_RETRY_GAP_MS = 30 * 60 * 1000;      // a failed try waits this long before the next
const CUT_GIVEUP_KEEP_MS = 24 * 60 * 60 * 1000; // failures that weren't Claude's verdict (outages) are retried after a day
function cutStateLoad() {
  if (!AIRTABLE_TOKEN) return Promise.resolve();
  if (!cutStateLoading) cutStateLoading = airtableReq(`${AT_STATE_TBL}?maxRecords=1&filterByFormula=${encodeURIComponent(`{Key}='${CUT_STATE_KEY}'`)}`, { source: 'cut:load' })
    .then(data => {
      const rec = (data.records || [])[0];
      const saved = rec && rec.fields['Value'] ? JSON.parse(rec.fields['Value']) : {};
      for (const [k, v] of Object.entries(saved.failed || {})) if (!cutFailed.has(k)) cutFailed.set(k, v);
      for (const [k, v] of Object.entries(saved.tries || {})) if (!cutTries.has(k) && !cutFailed.has(k)) cutTries.set(k, v);
      cutStateLoaded = true;
    })
    .catch(e => { cutStateLoading = null; console.warn('social cut: could not load saved failures —', e.message); });
  return cutStateLoading;
}
function cutStateSave() {
  // Without the saved list in memory, a save would replace it with only today's failures.
  if (!cutStateLoaded) return cutStateLoad().then(() => cutStateLoaded ? cutStateSave() : console.warn('social cut: failures not saved (saved list could not be loaded)'));
  // Newest 200, errors cut short: Airtable's long text holds 100,000 characters.
  const failed = [...cutFailed].sort((a, b) => b[1].at - a[1].at).slice(0, 200).map(([k, v]) => [k, { error: String(v.error).slice(0, 200), at: v.at, final: !!v.final }]);
  return airtableReq(AT_STATE_TBL, { method: 'PATCH', source: 'cut:save', body: JSON.stringify({
    performUpsert: { fieldsToMergeOn: ['Key'] },
    records: [{ fields: { 'Key': CUT_STATE_KEY, 'Value': JSON.stringify({ failed: Object.fromEntries(failed), tries: Object.fromEntries(cutTries) }), 'Updated': new Date().toISOString() } }]
  }) }).catch(e => console.warn('social cut: could not save failures —', e.message));
}
const cutAuthorized = req => {
  const got = crypto.createHash('sha256').update(String(req.get('x-cut-key') || '')).digest();
  return !!CUT_KEY && crypto.timingSafeEqual(got, crypto.createHash('sha256').update(CUT_KEY).digest());
};

// Drive keeps every cut (for other uses too), named with the full EB number.
async function cutDriveFind(name) {
  if (cutDrive.has(name)) return cutDrive.get(name);
  const q = `'${CUT_DRIVE_FOLDER}' in parents and trashed = false and properties has { key='eb_social_cut' and value='${name}' }`;
  const d = await driveRequest('/files?q=' + encodeURIComponent(q) + '&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true');
  const id = d.files && d.files[0] && d.files[0].id;
  if (id) cutDrive.set(name, id);
  return id || null;
}
async function cutDriveSave(file, name, eb, title) {
  const token = await getValidGoogleToken();
  const fileName = `${eb} ${String(title || '').replace(/[\\/:*?"<>|]/g, '').trim()} - social 15s.mp4`.replace(/\s+/g, ' ');
  const metadata = { name: fileName, parents: [CUT_DRIVE_FOLDER], properties: { eb_number: eb || '', eb_social_cut: name } };
  const boundary = 'ebcut' + Date.now();
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: video/mp4\r\n\r\n`, 'utf8'),
    fs.readFileSync(file), Buffer.from(`\r\n--${boundary}--`, 'utf8')
  ]);
  const up = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id&supportsAllDrives=true', {
    method: 'POST', headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': `multipart/related; boundary=${boundary}` }, body
  });
  if (!up.ok) throw new Error('Drive upload failed ' + up.status + ': ' + (await up.text().catch(() => '')).slice(0, 200));
  const id = (await up.json()).id;
  cutDrive.set(name, id);
  return id;
}
async function cutDriveFetch(id, file) {
  const token = await getValidGoogleToken();
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, { headers: { 'Authorization': 'Bearer ' + token }, timeout: FETCH_VIDEO_TIMEOUT_MS });
  if (!r.ok) throw new Error(`Drive download failed (${r.status})`);
  const tmp = file + '.part';
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    r.body.on('error', reject); out.on('error', reject); out.on('finish', resolve);
    r.body.pipe(out);
  });
  fs.renameSync(tmp, file);
}

// The social cut for a listing video: { status: 'ready', url }, { status: 'working', stage } or
// { status: 'failed', error }. A cut not on disk is looked for in Drive (at most every 10
// minutes); one not there yet waits for the video maker.
// A cut that failed for good — or gave up after outages, which gets another chance after a day.
function cutFailure(name) {
  const f = cutFailed.get(name);
  if (f && f.final === false && Date.now() - f.at > CUT_GIVEUP_KEEP_MS) { cutFailed.delete(name); cutStateSave(); return null; }
  return f || null;
}
// A failed try is retried after CUT_RETRY_GAP_MS, not at the next run: on-demand runs come minutes
// apart, and three quick retries in a short outage would use them all up.
const cutRetryDue = name => { const t = cutTries.get(name); return !t || Date.now() - (t.at || 0) >= CUT_RETRY_GAP_MS; };
function cutStatus(src) {
  const name = cutName(src), file = path.join(BRAND_DIR, name);
  if (fs.existsSync(file)) return { status: 'ready', url: brandUrl(name) };
  const running = cutJobs.get(name);
  if (running) return { status: 'working', stage: running.stage };
  const failed = cutFailure(name);
  if (failed) return { status: 'failed', error: failed.error };
  if (!CUT_KEY) return { status: 'failed', error: '15-second cuts are paused for now' };
  if (Date.now() - (cutChecked.get(name) || 0) > CUT_DRIVE_RECHECK_MS) {
    cutChecked.set(name, Date.now());
    const job = { stage: 'checking Drive for the saved cut' };
    job.promise = cutDriveFind(name).then(id => id ? (job.stage = 'fetching the saved cut from Drive', cutDriveFetch(id, file)) : cutKick('a cut is wanted'));
    cutJobs.set(name, job);
    job.promise.catch(e => console.warn('social cut: Drive lookup failed —', e.message)).finally(() => cutJobs.delete(name));
    return { status: 'working', stage: job.stage };
  }
  const tried = cutTries.get(name);
  if (cutRetryDue(name)) cutKick('a cut is still wanted');
  return { status: 'working', stage: tried ? `the last try failed (${tried.error}); ${cutWaiting()}` : cutWaiting() };
}
const cutWanted = f => f['Media'] === 'Video' && !!f['Video URL'] && f['Video version'] !== 'Original video';
const cutForRow = f => cutStatus(f['Video URL']);

// GET /marketing/cut/:id — the social cut for a queue row; EB Master polls it for the preview.
app.get('/marketing/cut/:id', async (req, res) => {
  const rec = (await mktRecords().catch(() => [])).find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: 'queue row not found' });
  const f = rec.fields || {};
  if (f['Media'] !== 'Video' || !f['Video URL']) return res.json({ status: 'none' });
  res.json(cutForRow(f));
});

// GET /marketing/cut-jobs — for the video maker: the listing videos that still need a cut,
// approved posts first (soonest slot first), then drafts (newest first).
app.get('/marketing/cut-jobs', async (req, res) => {
  if (!cutAuthorized(req)) return res.status(403).json({ error: 'not allowed' });
  try {
    await cutStateLoad();
    const rows = (await mktRecords()).map(r => r.fields || {})
      .filter(f => (f['Status'] === 'Draft' || f['Status'] === 'Approved') && cutWanted(f));
    const rank = f => f['Status'] === 'Approved' ? [0, Date.parse(f['Scheduled for'] || '') || 0] : [1, -(Date.parse(f['Drafted'] || '') || 0)];
    rows.sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1]);
    const jobs = [], seen = new Set();
    for (const f of rows) {
      const name = cutName(f['Video URL']);
      if (seen.has(name)) continue;
      seen.add(name);
      if (fs.existsSync(path.join(BRAND_DIR, name)) || cutFailure(name) || !cutRetryDue(name)) continue;
      if (await cutDriveFind(name).catch(() => null)) continue; // fetched when its card or post asks
      jobs.push({ name, src: f['Video URL'], eb: f['EB Number'] || '' });
      if (jobs.length >= (+req.query.limit || 8)) break;
    }
    res.json({ jobs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /marketing/cut-upload/:name — a finished cut (the MP4 as the body). Kept on disk and
// saved to Drive under the piece's EB number and title.
// The key is checked before the video is read into memory.
app.post('/marketing/cut-upload/:name', (req, res, next) => cutAuthorized(req) ? next() : res.status(403).json({ error: 'not allowed' }), express.raw({ type: 'video/mp4', limit: '60mb' }), async (req, res) => {
  const name = req.params.name;
  if (!/^[a-f0-9]{32}\.mp4$/.test(name) || !Buffer.isBuffer(req.body) || req.body.length < 10000) return res.status(400).json({ error: 'bad cut' });
  try {
    const f = ((await mktRecords().catch(() => [])).map(r => r.fields || {}).find(x => x['Video URL'] && cutName(x['Video URL']) === name)) || {};
    const file = path.join(BRAND_DIR, name), tmp = file + '.part';
    fs.writeFileSync(tmp, req.body);
    fs.renameSync(tmp, file);
    const hadFailed = cutFailed.delete(name);
    if (cutTries.delete(name) || hadFailed) cutStateSave();
    console.log(`social cut: received ${name} for ${f['EB Number'] || '?'} (${Math.round(req.body.length / 1e6)} MB)`);
    if (!cutDrive.has(name)) await cutDriveSave(file, name, f['EB Number'] || '', f['Pin Title'] || '')
      .catch(e => console.warn('social cut: not saved to Drive —', e.message));
    res.json({ ok: true, url: brandUrl(name), driveId: cutDrive.get(name) || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /marketing/cut-failed/:name — the video maker couldn't make the cut. With retry, it tries
// again next run (up to CUT_MAX_TRIES); otherwise, or after that, the post goes out with the
// listing video as it is.
app.post('/marketing/cut-failed/:name', async (req, res) => {
  if (!cutAuthorized(req)) return res.status(403).json({ error: 'not allowed' });
  const name = req.params.name;
  if (!/^[a-f0-9]{32}\.mp4$/.test(name)) return res.status(400).json({ error: 'bad name' });
  const error = String((req.body && req.body.error) || 'no usable footage').slice(0, 300);
  await cutStateLoad();
  const count = ((cutTries.get(name) || {}).count || 0) + 1;
  const retry = !!(req.body && req.body.retry);
  if (retry && count < CUT_MAX_TRIES) cutTries.set(name, { count, error, at: Date.now() });
  else { cutTries.delete(name); cutFailed.set(name, { error, at: Date.now(), final: !retry }); }
  console.log(`social cut: ${name} failed (${error})${cutTries.has(name) ? ', will try again' : ''}`);
  await cutStateSave();
  res.json({ ok: true });
});

// ── Music on the social cut ──
// Patti picks the music for each piece's 15-second social cut on its Marketing card (asked
// 2026-11-14, after the Soundraw tracks were dropped on 2026-10-30): three suggestions at a time,
// "Show next three" for more, "No music", and "Not for us" to retire a track for good.
// Tracks come from Mixkit's free library (its license allows social media video posts for a
// business, no credit line). Each is kept in assets/music/<Mixkit ID>.mp3 as a 15-second clip,
// already cut to its best stretch, volume-matched and faded out by 14 s, so the card plays the
// same sound that posts. The Airtable "Music Library" table lists them (rows with a Mixkit ID;
// the old Soundraw rows have none and are ignored); unticking Active there, or "Not for us" on a
// card, takes a track out of the suggestions.
// The queue row's Music field holds the track's record ID, or "none". At post time the clip is
// laid under the finished cut. The video is copied as it is, not re-encoded, so this takes a
// second or two even on this small instance (the heavy smoothing stays in the GitHub Action).
// Music only goes on the 15-second cut: the original listing video posts with its own sound.
const AT_MUSIC_TBL = 'tbll5NtHpdzHjvlql';
const MUSIC_DIR = path.join(__dirname, 'assets', 'music');
const MUSIC_F = {
  track: 'fldsPSbkYKR6Dnk6Q', mood: 'fldC2xlPHIMrOE9lm', themes: 'fldXT0qUslNJrf7hc', active: 'fldKktrcNreHd1b4D',
  used: 'fldGsdrjIvXSCExCd', last: 'fldPaIg8gTaYQsjWR', note: 'fldEavf39ZpXWgdb5', mixkit: 'fldJJF3VS9aAo166D'
};
const MUSIC_VERSION = 1; // bump when the mix changes so old copies are remade
const MUSIC_FRESH_MS = 30 * 60 * 1000;
const musicClip = t => path.join(MUSIC_DIR, t.mixkit + '.mp3');
let musicCache = { at: 0, list: null };
async function musicLibrary({ force = false } = {}) {
  if (!force && musicCache.list && Date.now() - musicCache.at < MUSIC_FRESH_MS) return musicCache.list;
  let rows = [], offset = null;
  do {
    const data = await airtableReq(`${AT_MUSIC_TBL}?pageSize=100&returnFieldsByFieldId=true${offset ? '&offset=' + encodeURIComponent(offset) : ''}`);
    rows = rows.concat(data.records || []);
    offset = data.offset || null;
  } while (offset);
  const list = rows.map(r => {
    const f = r.fields || {};
    return { id: r.id, name: f[MUSIC_F.track] || '', mood: f[MUSIC_F.mood] || '', themes: f[MUSIC_F.themes] || [], active: !!f[MUSIC_F.active],
      used: f[MUSIC_F.used] || 0, last: f[MUSIC_F.last] || null, note: f[MUSIC_F.note] || '', mixkit: String(f[MUSIC_F.mixkit] || '').trim() };
  }).filter(t => t.name && /^\d+$/.test(t.mixkit) && fs.existsSync(musicClip(t)));
  musicCache = { at: Date.now(), list };
  return list;
}
const mktMusicId = f => (f && /^rec\w+$/.test(f['Music'] || '')) ? f['Music'] : null;
async function musicTrack(id) { return (await musicLibrary()).find(t => t.id === id) || null; }
// A small, stable number per piece and track: breaks ties the same way every time, so "Show next
// three" pages through a list that doesn't reshuffle between loads.
const musicJitter = (eb, id) => crypto.createHash('md5').update(eb + '|' + id).digest()[0] / 255;

// Every active track, best first, arranged so each group of three spreads across moods. Themes
// count most when they're the post's chosen angle, then the piece's own themes (more when in
// season); sympathy tracks rank lower for other pieces; tracks used lately drop back a little.
// Christmas tracks are left out once Christmas is out of season, whatever else they're tagged and
// even for a piece with Christmas in its title, unless the post's own angle is Christmas. Tracks of
// a musicLean theme (Spring) come up for every piece while it's in season, behind only tracks that
// match the post's angle (2026-12-31).
function musicRank(lib, { eb, rowTheme, pieceThemes, inSeason }) {
  const angleHasMusic = !rowTheme || lib.some(t => t.active && t.themes.includes(rowTheme));
  const weight = name => (name === rowTheme || (!angleHasMusic && name === 'Everyday') ? 4 : 0) + (pieceThemes.includes(name) ? (inSeason.includes(name) ? 3 : 2) : 0);
  const everyday = !pieceThemes.length || pieceThemes.includes('Everyday');
  const now = Date.now();
  const christmasOk = rowTheme === 'Christmas' || inSeason.includes('Christmas');
  const lean = MKT_THEMES.filter(t => t.musicLean && inSeason.includes(t.name)).map(t => t.name);
  const scored = lib.filter(t => t.active && (christmasOk || !t.themes.includes('Christmas'))).map(t => {
    let s = Math.max(0, ...t.themes.map(weight));
    if (t.themes.some(n => lean.includes(n))) s = Math.max(s, 5);
    if (!s && t.themes.includes('Everyday')) s = everyday ? 2 : 1;
    if (t.themes.includes('Sympathy & memorial') && !pieceThemes.includes('Sympathy & memorial') && rowTheme !== 'Sympathy & memorial') s -= 0.5;
    const ageDays = t.last ? (now - Date.parse(t.last)) / MKT_DAY_MS : 999;
    s -= (ageDays < 7 ? 1 : ageDays < 30 ? 0.3 : 0) + Math.min(0.6, t.used * 0.05) + musicJitter(eb, t.id) * 0.4;
    return { t, s };
  }).sort((a, b) => b.s - a.s);
  // Fill groups of three, taking a track of a new mood ahead of a close-scoring repeat.
  const out = [], left = scored.slice();
  while (left.length) {
    const group = [];
    while (group.length < 3 && left.length) {
      const moods = new Set(group.map(c => c.t.mood));
      const top = left[0];
      const fresh = left.find(c => !moods.has(c.t.mood) && top.s - c.s < 1.5);
      const pick = moods.has(top.t.mood) && fresh ? fresh : top;
      group.push(pick); left.splice(left.indexOf(pick), 1);
    }
    out.push(...group);
  }
  return out.map(c => c.t);
}
const musicPublic = t => t && { id: t.id, name: t.name, mood: t.mood, note: t.note, clip: `${SERVER_URL}/marketing/music/clip/${t.mixkit}.mp3` };

// GET /marketing/music/suggest/:eb — { current, tracks: [every active track, best first] }.
// The card shows them three at a time.
// The ranked tracks for one piece and its open queue rows.
async function musicRankFor(eb, rows) {
  const p = (await mktShopifyCandidates().catch(() => [])).find(c => ((c.variants && c.variants.nodes) || []).some(v => v.sku === eb));
  const text = p ? mktThemeText(p) : '';
  const pieceThemes = MKT_ALL_THEMES.filter(t => t.tags.test(text)).map(t => t.name);
  const inSeason = mktCalendar().filter(c => c.active).map(c => c.name);
  return musicRank(await musicLibrary(), { eb, rowTheme: (rows[0] && rows[0].fields['Theme']) || '', pieceThemes, inSeason });
}
app.get('/marketing/music/suggest/:eb', async (req, res) => {
  try {
    const eb = req.params.eb;
    const rows = (await mktRecords()).filter(r => r.fields['EB Number'] === eb && (r.fields['Status'] === 'Draft' || r.fields['Status'] === 'Approved'));
    const ranked = await musicRankFor(eb, rows), current = rows.map(r => r.fields['Music']).find(Boolean) || '';
    // A pick that's no longer suggested (a Christmas track in January) still shows by name.
    const picked = current && !ranked.some(t => t.id === current) && (await musicLibrary()).find(t => t.id === current && t.active);
    if (picked) ranked.push(picked);
    res.json({ current, tracks: ranked.map(musicPublic) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Approved video posts with no music picked yet (none chosen, not "No music", and posting the
// 15-second cut), grouped by piece.
function musicUnpicked(records) {
  const byEb = new Map();
  for (const r of records) {
    const f = r.fields || {};
    if (f['Status'] !== 'Approved' || f['Media'] !== 'Video' || !f['Video URL'] || f['Pin ID'] || f['Video version'] === 'Original video' || !f['EB Number']) continue;
    if (!byEb.has(f['EB Number'])) byEb.set(f['EB Number'], []);
    byEb.get(f['EB Number']).push(r);
  }
  // A piece counts as picked when any of its rows has a pick (the card saves all of them).
  for (const [eb, rows] of byEb) if (rows.some(r => r.fields['Music'])) byEb.delete(eb);
  return byEb;
}
// POST /marketing/music/fill-approved — gives each of those pieces its best suggestion, so the
// approved backlog posts with music; Patti can change any of them on its card. Among each piece's
// top three, the track given out least in this pass wins, so a run of Christmas pieces doesn't
// all get the same song. Saved 10 rows per Airtable call. ?dry=1 only counts.
app.post('/marketing/music/fill-approved', async (req, res) => {
  try {
    const pieces = musicUnpicked(await mktRecords());
    if (req.query.dry) return res.json({ pieces: pieces.size });
    const given = new Map(), updates = [], picked = [];
    for (const [eb, rows] of pieces) {
      const top = (await musicRankFor(eb, rows)).slice(0, 3);
      if (!top.length) continue;
      const t = top.reduce((best, x) => (given.get(x.id) || 0) < (given.get(best.id) || 0) ? x : best, top[0]);
      given.set(t.id, (given.get(t.id) || 0) + 1);
      picked.push({ eb, track: t.name });
      for (const r of rows) updates.push({ id: r.id, fields: { 'Music': t.id } });
    }
    for (let i = 0; i < updates.length; i += 10) {
      const d = await airtableReq(AT_MARKETING_TBL, { method: 'PATCH', body: JSON.stringify({ records: updates.slice(i, i + 10), typecast: true }) });
      mktCacheUpsert(d.records || []);
    }
    console.log(`music: gave ${picked.length} approved piece(s) their top suggestion`);
    res.json({ ok: true, pieces: picked });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /marketing/music/clip/<Mixkit ID>.mp3 — the clip, for listening on the card.
app.get('/marketing/music/clip/:name', (req, res) => {
  if (!/^\d+\.mp3$/.test(req.params.name)) return res.status(404).end();
  const file = path.join(MUSIC_DIR, req.params.name);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.type('audio/mpeg').sendFile(file, { maxAge: '7d' });
});

// POST /marketing/music/:id/retire — "Not for us": unticks Active so the track is never suggested
// again (tick it back in Airtable to undo).
app.post('/marketing/music/:id/retire', async (req, res) => {
  if (!/^rec\w{14}$/.test(req.params.id)) return res.status(400).json({ error: 'bad track' });
  try {
    await airtableReq(`${AT_MUSIC_TBL}/${req.params.id}`, { method: 'PATCH', body: JSON.stringify({ fields: { [MUSIC_F.active]: false } }) });
    if (musicCache.list) { const t = musicCache.list.find(x => x.id === req.params.id); if (t) t.active = false; }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The cut with the track under it, made once per cut and track and kept with the other copies.
const musicJobs = new Map(), musicCounted = new Set(); // counted once per piece, not per channel
function musicMix(cutFile, track) {
  const name = crypto.createHash('sha256').update(`${MUSIC_VERSION}|music|${path.basename(cutFile)}|${track.mixkit}`).digest('hex').slice(0, 32) + '.mp4';
  const file = path.join(BRAND_DIR, name);
  if (fs.existsSync(file)) return Promise.resolve(name);
  if (!musicJobs.has(name)) {
    const job = (async () => {
      if (!fs.existsSync(cutFile)) throw new Error('the 15-second cut is not on the server');
      const log = await ffmpeg(['-i', cutFile], { allowFail: true });
      const m = log.match(/Duration: (\d+):(\d+):([\d.]+)/);
      const d = m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 14;
      const tmp = file + '.part.mp4';
      // The clip already fades out by 14 s; a short fade at the cut's own end catches a cut that
      // runs a little shorter.
      await ffmpeg(['-i', cutFile, '-i', musicClip(track), '-map', '0:v', '-map', '1:a',
        '-af', `atrim=0:${d.toFixed(2)},afade=t=out:st=${Math.max(0, d - 0.6).toFixed(2)}:d=0.6`,
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', tmp], { timeoutMs: 2 * 60 * 1000 });
      fs.renameSync(tmp, file);
      console.log(`music: ${track.name} added under ${path.basename(cutFile)} (${name})`);
      return name;
    })();
    musicJobs.set(name, job);
    job.catch(() => {}).finally(() => musicJobs.delete(name));
  }
  return musicJobs.get(name);
}
// Counts a track as used, so the same few don't come up first every time. Never throws.
function musicUsed(track) {
  track.used++; track.last = new Date().toISOString();
  airtableReq(`${AT_MUSIC_TBL}/${track.id}`, { method: 'PATCH', body: JSON.stringify({ fields: { [MUSIC_F.used]: track.used, [MUSIC_F.last]: track.last } }) })
    .catch(e => console.warn('music: usage not saved —', e.message));
}
// The video URL to post: the cut with the chosen music, or the cut as it is (with a note when the
// music couldn't be added).
async function musicForPost(f, cutUrl, notes) {
  const id = mktMusicId(f);
  if (!id) return cutUrl;
  const track = await musicTrack(id).catch(() => null);
  if (!track) { notes.push('Video posted without music: the chosen track is no longer in the Music Library.'); return cutUrl; }
  try {
    const name = await musicMix(path.join(BRAND_DIR, path.basename(new URL(cutUrl).pathname)), track);
    if (!musicCounted.has(name)) { musicCounted.add(name); musicUsed(track); }
    return brandUrl(name);
  } catch (e) {
    notes.push('Video posted without music: ' + e.message);
    return cutUrl;
  }
}

function mktChannelReady(channel) {
  if (channel === 'Instagram') return metaConnected() && !!metaAuth.igId;
  if (channel === 'Facebook') return metaConnected();
  return pinConnected();
}

// Each publisher returns { id, url, note }; note is set when a video fell back to a photo.
async function mktPublishPinterest(f) {
  const body = {
    board_id: await pinBoardId(f['Board'] || 'Everyday Faux Florals'),
    title: f['Pin Title'], description: f['Description'], link: mktTrackedUrl(f['Product URL'], f), alt_text: f['Alt Text'] || undefined,
    media_source: { source_type: 'image_url', url: f['Image URL'] }
  };
  let note = null;
  if (f['Media'] === 'Video' && f['Video URL']) {
    try { body.media_source = { source_type: 'video_id', media_id: await pinUploadVideo(f['Video URL']), cover_image_url: f['Image URL'] }; }
    catch (e) { note = 'Posted as a photo pin — the video failed: ' + e.message; }
  }
  let pin;
  try { pin = await pinApi('/pins', { method: 'POST', body }); }
  catch (e) {
    // A board made while the connection was in Pinterest's Sandbox (Oct 2026) still shows up in the
    // real board list, but Pinterest refuses real pins on it ("Christmas Wreaths & Decor", 2026-11-14).
    // Pin to a real board under a slightly different name instead, from now on.
    if (!/non-sandbox pins on sandbox boards/i.test(e.message)) throw e;
    const name = f['Board'] || 'Everyday Faux Florals';
    pinSandboxBoards.add(name.toLowerCase());
    body.board_id = await pinBoardId(name);
    console.warn(`Pinterest: "${name}" is a leftover Sandbox board; pinning to "${pinRealBoardName(name)}" instead`);
    pin = await pinApi('/pins', { method: 'POST', body });
  }
  return { id: pin.id, url: `https://www.pinterest.com/pin/${pin.id}/`, note };
}

// Instagram publishes in two steps: create a media container (a Reel from the listing video,
// or the photo), wait until Instagram has processed it, then publish it.
async function metaWaitForContainer(id) {
  for (let i = 0; i < 60; i++) { // up to ~5 minutes
    const s = await metaApi('/' + id, { params: { fields: 'status_code', access_token: metaAuth.pageToken } });
    if (s.status_code === 'FINISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('Instagram could not process the media');
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error('Instagram is still processing the video — tap Retry in a few minutes');
}
async function mktPublishInstagram(f) {
  const ig = metaAuth.igId, access_token = metaAuth.pageToken;
  const container = async params => {
    const c = await metaApi(`/${ig}/media`, { method: 'POST', params: { ...params, caption: f['Description'], access_token } });
    await metaWaitForContainer(c.id);
    return c.id;
  };
  let note = null, creation_id = null;
  if (f['Media'] === 'Video' && f['Video URL']) {
    try { creation_id = await container({ media_type: 'REELS', video_url: f['Video URL'], cover_url: f['Image URL'], share_to_feed: 'true' }); }
    catch (e) { note = 'Posted as a photo — the video failed: ' + e.message; }
  }
  if (!creation_id) creation_id = await container({ image_url: f['Image URL'] });
  const media = await metaApi(`/${ig}/media_publish`, { method: 'POST', params: { creation_id, access_token } });
  const info = await metaApi('/' + media.id, { params: { fields: 'permalink', access_token } }).catch(() => ({}));
  return { id: media.id, url: info.permalink || `https://www.instagram.com/${metaAuth.igUsername || ''}/`, note };
}

// Facebook Page post: the listing video (Facebook fetches Shopify's MP4 from its URL), or the
// photo with the post text as its message.
async function mktPublishFacebook(f) {
  const page = metaAuth.pageId, access_token = metaAuth.pageToken;
  f = { ...f, 'Description': mktTrackText(f['Description'], f) };
  let note = null;
  if (f['Media'] === 'Video' && f['Video URL']) {
    try {
      const v = await metaApi(`/${page}/videos`, { method: 'POST', video: true, params: { file_url: f['Video URL'], description: f['Description'], access_token } });
      return { id: v.id, url: `https://www.facebook.com/${page}/videos/${v.id}/`, note };
    } catch (e) { note = 'Posted as a photo — the video failed: ' + e.message; }
  }
  const p = await metaApi(`/${page}/photos`, { method: 'POST', params: { url: f['Image URL'], message: f['Description'], access_token } });
  const postId = p.post_id || p.id;
  return { id: postId, url: `https://www.facebook.com/${postId}`, note };
}

// Post one approved queue row to its channel. A video that fails falls back to a photo so an
// approved post always goes out; the reason is kept in Notes and Media switches to Photo.
const mktPosting = new Set();
// An approved video post holds (up to CUT_MAX_WAIT_MS) while its social cut is still being made.
function mktWaitingForCut(f) {
  if (!cutWanted(f)) return false;
  const cut = cutForRow(f);
  const waited = Date.now() - (Date.parse(f['Scheduled for'] || f['Status changed'] || '') || 0);
  if (cut.status !== 'working' || waited >= CUT_MAX_WAIT_MS) return false;
  console.log(`marketing: ${f['EB Number']} waits for its social video cut (${cut.stage})`);
  return true;
}
async function mktPostPin(id) {
  if (mktPosting.has(id)) return;
  mktPosting.add(id);
  const save = async fields => { const d = await airtableReq(`${AT_MARKETING_TBL}/${id}`, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) }); mktCacheUpsert([d]); return d; };
  try {
    // A post still waiting for its cut is decided from the copy in hand: the 5-minute tick used to
    // reload the whole queue from Airtable each time just to find out it was still waiting.
    const held = (mktCache.records || []).find(r => r.id === id);
    if (held && mktWaitingForCut(held.fields || {})) return;
    const rec = (await mktRecords()).find(r => r.id === id) || await airtableReq(`${AT_MARKETING_TBL}/${id}`);
    const f = rec.fields || {};
    if (f['Status'] !== 'Approved' || f['Pin ID']) return;
    const channel = mktChannel(f);
    // Post the logo-branded photo and the social video cut; the row keeps the Shopify originals.
    // A cut still being made holds the post until a later tick; a failed cut posts the original.
    let video = f['Video URL'], videoNote = null;
    if (cutWanted(f)) {
      if (mktWaitingForCut(f)) return;
      const cut = cutForRow(f);
      if (cut.status === 'working') cut.error = 'it was still not ready after 3 hours';
      if (cut.status === 'ready') video = cut.url;
      else videoNote = 'Posted the listing video as it is — the 15-second cut failed: ' + cut.error;
    }
    const media = await mktBrandRow(f);
    if (videoNote) media.notes.push(videoNote);
    // Patti's music goes under the 15-second cut only.
    else if (video !== f['Video URL']) video = await musicForPost(f, video, media.notes);
    const g = { ...f, 'Image URL': media.image, 'Video URL': video };
    const post = await (channel === 'Instagram' ? mktPublishInstagram(g) : channel === 'Facebook' ? mktPublishFacebook(g) : mktPublishPinterest(g));
    if (channel === 'Instagram') mktSeenOnInstagram(f['Product URL']);
    const fields = { 'Status': 'Posted', 'Status changed': new Date().toISOString(), 'Pin ID': post.id, 'Pin URL': post.url, 'Post error': '' };
    const notes = [...media.notes, post.note].filter(Boolean);
    if (notes.length) fields['Notes'] = [f['Notes'], ...notes].filter(Boolean).join('\n');
    if (post.note) fields['Media'] = 'Photo';
    console.log(`marketing: posted ${f['EB Number']} to ${channel} as ${post.id}${post.note ? ' (photo fallback)' : ''}`);
    // It's live now, so the copy in memory says Posted before Airtable is told: if that save
    // failed (the monthly API cap), the row stayed Approved and went out again every 5 minutes.
    mktPostedUnsaved.set(id, fields);
    mktCacheUpsert([{ ...rec, fields: { ...f, ...fields } }]);
    await mktSavePosted(id);
    return;
  } catch (e) {
    console.warn(`marketing: posting ${id} failed —`, e.message);
    await save({ 'Post error': e.message.slice(0, 1000) }).catch(() => {});
  } finally { mktPosting.delete(id); }
}
// Instagram captions can't carry links, so they point to the link in bio, which goes to the
// "Seen on Instagram" collection (/collections/seen-on-instagram, made 2026-11-15): an automatic
// collection of in-stock products tagged seen_on_instagram, newest first. A piece is tagged when
// it posts to Instagram, so whoever taps through from a post finds it near the top. Never throws.
const IG_SEEN_TAG = 'seen_on_instagram';
async function mktSeenOnInstagram(productUrl) {
  try {
    const handle = (String(productUrl || '').match(/\/products\/([^/?#]+)/) || [])[1];
    if (!handle) return;
    const d = await shopifyGraphql(`query($q:String!){products(first:1,query:$q){nodes{id tags}}}`, { q: `handle:${handle}` });
    const p = d && d.data && d.data.products && d.data.products.nodes[0];
    if (!p || (p.tags || []).includes(IG_SEEN_TAG)) return;
    const r = await shopifyGraphql(`mutation($id:ID!,$tags:[String!]!){tagsAdd(id:$id,tags:$tags){userErrors{message}}}`, { id: p.id, tags: [IG_SEEN_TAG] });
    const errs = (r && r.errors) || (r && r.data && r.data.tagsAdd && r.data.tagsAdd.userErrors) || [];
    if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
  } catch (e) { console.warn(`marketing: couldn't tag ${productUrl} as seen on Instagram —`, e.message); }
}
// Posts that went out but aren't saved as Posted in Airtable yet: kept in the cache (and over
// reloads, see mktRecords) and saved again on the 5-minute tick. Never throws.
const mktPostedUnsaved = new Map(); // id → fields
async function mktSavePosted(id) {
  const fields = mktPostedUnsaved.get(id);
  if (!fields) return;
  try {
    const d = await airtableReq(`${AT_MARKETING_TBL}/${id}`, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
    if (mktPostedUnsaved.get(id) === fields) mktPostedUnsaved.delete(id);
    mktCacheUpsert([d]);
  } catch (e) {
    console.warn(`marketing: ${id} was posted but saving that to Airtable failed, will retry —`, e.message);
  }
}

// Approved rows that never went out: approved before their channel was connected, or cut off
// by a restart mid-post. Posted one at a time so two pins can't both create a missing board.
// The background pass skips rows with a Post error so a failing post waits for Retry
// instead of being retried on every app open.
// Spreading posts out: a few slots per channel per day, at times that suit the channel.
// Pinterest rewards a steady stream of fresh pins, so it gets three (about 9 am, 2 pm and 8 pm
// Central); Instagram (noon) and Facebook (2 pm) get one, since more per day splits their reach.
// Hours are UTC, so they shift an hour with daylight saving. Days are counted in Central time.
// Approving books the first free slot; if a slot earlier today was missed and nothing went
// out on that channel in the last few hours, it goes out now.
const MKT_SLOT_UTC_HOURS = { Pinterest: [1, 14, 19], Instagram: [17], Facebook: [19] };
// Holiday push (asked for 2026-11-05): a second, evening post on Instagram (about 7 pm Central)
// and Facebook (about 8 pm) on Central days up to and including `until`, so the Christmas queue
// is out before Christmas. Set to null to go back to one a day.
const MKT_EXTRA_SLOTS = { until: '2026-12-24', hours: { Instagram: [1], Facebook: [2] } };
const MKT_SLOT_GAP_MS = 3 * 60 * 60 * 1000;
const mktLocalDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
const mktExtraHours = channel => (MKT_EXTRA_SLOTS && MKT_EXTRA_SLOTS.hours[channel]) || [];
// How many posts a channel gets on a Central day (YYYY-MM-DD).
const mktSlotsPerDay = (channel, day) => (MKT_SLOT_UTC_HOURS[channel] || [18]).length + (MKT_EXTRA_SLOTS && day <= MKT_EXTRA_SLOTS.until ? mktExtraHours(channel).length : 0);
function mktNextSlot(channel, records, now = new Date()) {
  const extra = mktExtraHours(channel);
  const hours = [...(MKT_SLOT_UTC_HOURS[channel] || [18]), ...extra];
  // An extra (holiday) hour only counts on days inside the push.
  const offered = slot => !extra.includes(slot.getUTCHours()) || (MKT_EXTRA_SLOTS && mktLocalDay(slot) <= MKT_EXTRA_SLOTS.until);
  const times = records.filter(r => mktChannel(r.fields) === channel).map(r => {
    const f = r.fields || {};
    if (f['Status'] === 'Posted') return Date.parse(f['Status changed'] || '');
    if (f['Status'] === 'Approved' && f['Scheduled for']) return Date.parse(f['Scheduled for']);
    return NaN;
  }).filter(t => !isNaN(t));
  const perDay = {};
  for (const t of times) { const k = mktLocalDay(new Date(t)); perDay[k] = (perDay[k] || 0) + 1; }
  const free = slot => (perDay[mktLocalDay(slot)] || 0) < mktSlotsPerDay(channel, mktLocalDay(slot)) && !times.some(t => Math.abs(t - slot) < MKT_SLOT_GAP_MS);
  const today = mktLocalDay(now);
  for (let i = -1; i < 367; i++) {
    const day = [...hours].sort((a, b) => a - b).map(h => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i, h))).filter(offered);
    for (const slot of day) {
      if (slot > now) { if (free(slot)) return slot; }
      else if (mktLocalDay(slot) === today && free(now)) return now;
    }
  }
  return now;
}
const mktIsDue = f => !f['Scheduled for'] || Date.parse(f['Scheduled for']) <= Date.now();
// Posts whose slot has arrived go out on a 5-minute tick. It reads only the in-memory queue
// (every write goes through this server), so it costs no Airtable calls.
setInterval(() => { for (const id of [...mktPostedUnsaved.keys()]) mktSavePosted(id); if (mktCache.records) { mktPostPending(mktCache.records, { skipErrored: true }).catch(e => console.warn('marketing: scheduled posting failed —', e.message)); mktMaybeAutoRun(mktCache.records, { post: false }); } }, 5 * 60 * 1000);

let mktPendingBusy = false;
async function mktPostPending(records, { skipErrored = false } = {}) {
  if (mktPendingBusy) return;
  const ids = records.filter(r => {
    const f = r.fields || {};
    return f['Status'] === 'Approved' && !f['Pin ID'] && mktIsDue(f) && !(skipErrored && f['Post error']) && !mktPosting.has(r.id) && mktChannelReady(mktChannel(f));
  }).map(r => r.id);
  if (!ids.length) return;
  mktPendingBusy = true;
  try {
    console.log(`marketing: posting ${ids.length} approved post(s) that were waiting`);
    for (const id of ids) await mktPostPin(id);
  } finally { mktPendingBusy = false; }
}

// When a piece sells: drafts that never went out are skipped. Live pins are pointed at similar
// in-stock pieces instead of a sold-out page (manually posted pins too, when their Pin URL was
// pasted in), and Facebook posts get a note at the top with the similar-pieces link. Instagram
// captions can't be edited through the API, so those posts are left as they are.
const PIN_SOLD_LEAD = 'This piece has found its home. Explore similar arrangements, handmade by Patti. ';
async function mktHandleSold(sku) {
  const rows = (await mktRecords()).filter(r => String((r.fields || {})['EB Number'] || '').trim() === sku);
  for (const r of rows) {
    const f = r.fields, now = new Date().toISOString(), channel = mktChannel(f);
    const patch = async fields => mktCacheUpsert([await airtableReq(`${AT_MARKETING_TBL}/${r.id}`, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) })]);
    if ((f['Status'] === 'Draft' || f['Status'] === 'Approved') && !mktPosting.has(r.id)) {
      await patch({ 'Status': 'Skipped', 'Status changed': now, 'Notes': [f['Notes'], 'Skipped automatically: the piece sold before this was posted.'].filter(Boolean).join('\n') });
      continue;
    }
    if (f['Status'] !== 'Posted' || f['Sold redirect']) continue;
    const similar = mktTrackedUrl(f['Similar URL'] || SHOP_COLLECTIONS_URL + 'shop-all', f, { sold: true });
    if (channel === 'Instagram') {
      await patch({ 'Sold redirect': now }); // nothing to change; marks it handled for the daily sweep
      continue;
    }
    if (channel === 'Facebook') {
      if (!f['Pin ID'] || !metaConnected()) continue;
      const text = `Update: this one has found its home. Similar pieces are in the shop: ${similar}\n\n${mktTrackText(f['Description'], f) || ''}`;
      await metaApi('/' + f['Pin ID'], { method: 'POST', params: { [f['Media'] === 'Video' ? 'description' : 'message']: text, access_token: metaAuth.pageToken } });
      await patch({ 'Sold redirect': now });
      console.log(`marketing: ${sku} sold — Facebook post ${f['Pin ID']} now points to similar pieces`);
      continue;
    }
    const pinId = f['Pin ID'] || ((String(f['Pin URL'] || '').match(/\/pin\/(\d+)/) || [])[1]);
    if (!pinId || !pinConnected()) continue;
    await pinApi('/pins/' + pinId, { method: 'PATCH', body: {
      link: similar,
      description: (PIN_SOLD_LEAD + (f['Description'] || '')).slice(0, 500)
    } });
    await patch({ 'Sold redirect': now });
    console.log(`marketing: ${sku} sold — pin ${pinId} now points to similar pieces`);
  }
}
function mktHandleSoldSoon(sku) { mktHandleSold(sku).catch(e => console.warn(`marketing: sold handling for ${sku} failed —`, e.message)); }
// Catch-up for sales recorded only in Airtable (craft fairs, manual edits).
async function mktSoldSweep() {
  await invEnsure();
  const skus = new Set((await mktRecords()).filter(r => {
    const f = r.fields || {};
    return (f['Status'] === 'Draft' || f['Status'] === 'Approved' || (f['Status'] === 'Posted' && !f['Sold redirect']))
      && invFindBySku(String(f['EB Number'] || '').trim()).some(i => i.fields['Status'] === 'Sold');
  }).map(r => String(r.fields['EB Number']).trim()));
  for (const sku of skus) await mktHandleSold(sku).catch(e => console.warn(`marketing: sold sweep for ${sku} failed —`, e.message));
}

// ── Queue clean-up ──
// The queue only ever grew (about 130 rows a week), and on Airtable's Free plan a base holds
// 1,000 records (2026-11-20). Rows are deleted once nothing reads them any more:
//   • Skipped because the piece sold: after a week (they only explain the skip).
//   • Skipped by Patti: after the 30-day cooldown, when they no longer hold the piece back.
//   • Posted: older than 90 days (past the results report and Pinterest's 90-day stats), except
//     the 2 newest per piece and channel while the piece is in stock, since reposts reuse them as
//     "don't repeat this", and except posts of a sold piece still waiting for their sold redirect.
// Drafts and approved rows are never touched. Runs with the daily sold sweep; capped per run
// so a backlog spreads over a few days instead of a burst of Airtable calls.
const MKT_PRUNE_SOLD_SKIP_MS = 7 * MKT_DAY_MS;
const MKT_PRUNE_POSTED_MS = 90 * MKT_DAY_MS;
const MKT_PRUNE_KEEP_POSTS = 2;
const MKT_PRUNE_MAX = 200;
function mktPrunePlan(records, { now = Date.now(), isSold = () => false } = {}) {
  const age = f => now - (Date.parse(f['Status changed'] || f['Drafted'] || '') || now);
  const out = [], keep = new Map(); // sku|channel → posted rows, newest first
  for (const r of records) {
    const f = r.fields || {};
    if (f['Status'] !== 'Posted') continue;
    const k = String(f['EB Number'] || '').trim() + '|' + mktChannel(f);
    (keep.get(k) || keep.set(k, []).get(k)).push(r);
  }
  for (const list of keep.values()) list.sort((a, b) => String(b.fields['Status changed'] || '').localeCompare(String(a.fields['Status changed'] || '')));
  for (const r of records) {
    const f = r.fields || {}, sku = String(f['EB Number'] || '').trim();
    if (mktPosting.has(r.id) || mktPostedUnsaved.has(r.id)) continue;
    let why = null;
    if (f['Status'] === 'Skipped') {
      if (/Skipped automatically: the piece sold/.test(f['Notes'] || '')) { if (age(f) >= MKT_PRUNE_SOLD_SKIP_MS) why = 'skipped, piece sold'; }
      else if (age(f) >= Math.max(MKT_COOLDOWN_MS, mktCooldownMs(mktChannel(f)))) why = 'skipped, cooldown over';
    } else if (f['Status'] === 'Posted' && age(f) >= MKT_PRUNE_POSTED_MS) {
      const sold = sku && isSold(sku);
      if (sold) { if (f['Sold redirect'] || !(f['Pin ID'] || f['Pin URL'])) why = 'posted, piece sold'; }
      else if (!keep.get(sku + '|' + mktChannel(f)).slice(0, MKT_PRUNE_KEEP_POSTS).includes(r)) why = 'posted, older than the 2 kept';
    }
    if (why) out.push({ id: r.id, sku, channel: mktChannel(f), status: f['Status'], changed: f['Status changed'] || f['Drafted'] || null, why });
  }
  return out;
}
async function mktPruneQueue({ dryRun = false } = {}) {
  await invEnsure();
  const isSold = sku => invFindBySku(sku).some(i => i.fields['Status'] === 'Sold');
  const plan = mktPrunePlan(await mktRecords(), { isSold });
  const batch = plan.slice(0, MKT_PRUNE_MAX);
  if (dryRun || !batch.length) return { due: plan.length, deleted: 0, rows: plan };
  let deleted = 0;
  for (let i = 0; i < batch.length; i += 10) { // Airtable deletes up to 10 records per call
    const ids = batch.slice(i, i + 10).map(x => x.id);
    const d = await airtableReq(`${AT_MARKETING_TBL}?` + ids.map(id => 'records%5B%5D=' + id).join('&'), { method: 'DELETE', source: 'marketing-prune' });
    const gone = new Set((d.records || []).filter(x => x.deleted).map(x => x.id));
    if (mktCache.records) mktCache.records = mktCache.records.filter(x => !gone.has(x.id));
    for (const id of gone) mktCache.savedDuringLoad.delete(id);
    deleted += gone.size;
  }
  console.log(`marketing: queue clean-up deleted ${deleted} old row(s)` + (plan.length > deleted ? `, ${plan.length - deleted} left for the next run` : ''));
  return { due: plan.length, deleted, rows: batch };
}

// ── Results report ──
// What the posts did: per-post stats from each channel (Pinterest views/saves/clicks; Instagram
// and Facebook likes, comments, shares), shop visits by channel and piece from the tagged links
// (needs the read_reports scope — without it the report says so and skips visits), and orders
// with the visit that led to them. Kept for an hour; ?refresh=1 rebuilds it.
const MKT_REPORT_POST_DAYS = 30; // posts this recent get their stats looked up
const mktReportCache = new Map(); // days → { at, data }
let shopScopesCache = { at: 0, list: null };
async function shopGrantedScopes() {
  if (shopScopesCache.list && Date.now() - shopScopesCache.at < 10 * 60 * 1000) return shopScopesCache.list;
  const r = await fetch(`https://${SHOPIFY_STORE}/admin/oauth/access_scopes.json`, { headers: { 'X-Shopify-Access-Token': shopifyAccessToken } });
  const d = await r.json().catch(() => ({}));
  shopScopesCache = { at: Date.now(), list: (d.access_scopes || []).map(s => s.handle) };
  return shopScopesCache.list;
}
// The channel a visit or order came from: the tagged link first, then the referring site.
function mktVisitChannel(utmSource, referrer) {
  const s = String(utmSource || '').toLowerCase(), ref = String(referrer || '').toLowerCase();
  if (s === 'ig' || s === 'instagram' || (!s && ref.includes('instagram'))) return 'Instagram';
  if (s === 'facebook' || s === 'fb' || (!s && ref.includes('facebook'))) return 'Facebook';
  if (s === 'pinterest' || (!s && ref.includes('pinterest'))) return 'Pinterest';
  return null;
}
async function mktPostStats(f, now) {
  const id = String(f['Pin ID'] || ''), channel = mktChannel(f);
  if (channel === 'Pinterest') {
    if (!pinConnected()) return null;
    const day = d => d.toISOString().slice(0, 10);
    const posted = new Date(Math.max(Date.parse(f['Status changed']) || now, now - 89 * MKT_DAY_MS));
    const d = await pinApi(`/pins/${id}/analytics?start_date=${day(posted)}&end_date=${day(new Date(now))}&metric_types=IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK`);
    const m = (d.all && d.all.summary_metrics) || {};
    return { views: m.IMPRESSION || 0, saves: m.SAVE || 0, clicks: (m.PIN_CLICK || 0) + (m.OUTBOUND_CLICK || 0), shopClicks: m.OUTBOUND_CLICK || 0 };
  }
  if (!metaConnected()) return null;
  const access_token = metaAuth.pageToken;
  if (channel === 'Instagram') {
    const d = await metaApi('/' + id, { params: { fields: 'like_count,comments_count', access_token } });
    return { likes: d.like_count || 0, comments: d.comments_count || 0 };
  }
  const total = x => (x && x.summary && x.summary.total_count) || 0;
  if (!id.includes('_')) { // a Page video: its id isn't a post id
    const d = await metaApi('/' + id, { params: { fields: 'likes.limit(0).summary(true),comments.limit(0).summary(true)', access_token } });
    return { likes: total(d.likes), comments: total(d.comments) };
  }
  const d = await metaApi('/' + id, { params: { fields: 'reactions.limit(0).summary(true),comments.limit(0).summary(true),shares', access_token } });
  return { likes: total(d.reactions), comments: total(d.comments), shares: (d.shares && d.shares.count) || 0 };
}
async function mktShopVisits(days) {
  const scopes = await shopGrantedScopes();
  if (!scopes.includes('read_reports')) return { available: false, note: 'Shop visits need the read_reports permission on the Shopify app. Orders below still show where buyers came from.' };
  const q = `FROM sessions SHOW sessions, sessions_with_cart_additions, sessions_that_completed_checkout GROUP BY referrer_source, referrer_name, utm_source, utm_content SINCE -${days}d UNTIL today`;
  const d = await shopifyGraphql(`query($q:String!){shopifyqlQuery(query:$q){parseErrors tableData{rows}}}`, { q });
  const res = d.data && d.data.shopifyqlQuery;
  if (!res || (res.parseErrors || []).length || !res.tableData) return { available: false, note: 'Shopify didn’t return visits: ' + ((res && res.parseErrors && res.parseErrors[0]) || (d.errors && d.errors[0] && d.errors[0].message) || 'unknown error') };
  const out = { available: true, total: 0, byChannel: {}, byPiece: {} };
  for (const r of res.tableData.rows || []) {
    const n = +r.sessions || 0, carts = +r.sessions_with_cart_additions || 0, orders = +r.sessions_that_completed_checkout || 0;
    out.total += n;
    const ch = mktVisitChannel(r.utm_source, r.referrer_source === 'social' ? r.referrer_name : '');
    if (!ch) continue;
    const c = out.byChannel[ch] = out.byChannel[ch] || { visits: 0, carts: 0, checkouts: 0 };
    c.visits += n; c.carts += carts; c.checkouts += orders;
    const sku = /^EB-/i.test(r.utm_content || '') ? r.utm_content.toUpperCase() : null;
    if (sku) { const p = out.byPiece[sku] = out.byPiece[sku] || { visits: 0, carts: 0 }; p.visits += n; p.carts += carts; }
  }
  return out;
}
async function mktShopOrders(days, postedBySku) {
  const since = new Date(Date.now() - days * MKT_DAY_MS).toISOString().slice(0, 10);
  const d = await shopifyGraphql(`query($q:String!){orders(first:50,sortKey:CREATED_AT,reverse:true,query:$q){nodes{name createdAt cancelledAt totalPriceSet{shopMoney{amount}} lineItems(first:10){nodes{sku title}} customerJourneySummary{firstVisit{source utmParameters{source content}} lastVisit{source utmParameters{source content}}}}}}`, { q: 'created_at:>=' + since });
  if (d.errors) throw new Error('Shopify orders: ' + d.errors[0].message);
  return ((d.data && d.data.orders && d.data.orders.nodes) || []).filter(o => !o.cancelledAt).map(o => {
    const j = o.customerJourneySummary || {}, last = j.lastVisit || {}, first = j.firstVisit || {};
    const utm = last.utmParameters || first.utmParameters || {};
    const skus = o.lineItems.nodes.map(l => l.sku).filter(Boolean);
    const at = Date.parse(o.createdAt);
    return {
      name: o.name, createdAt: o.createdAt, total: +(o.totalPriceSet.shopMoney.amount || 0),
      pieces: o.lineItems.nodes.map(l => ({ sku: l.sku || '', title: l.title })),
      cameFrom: mktVisitChannel(utm.source, last.source || first.source) || last.source || first.source || 'unknown',
      taggedPiece: utm.content || null,
      // Channels each sold piece was posted on before the order, whatever the buyer's last click was.
      postedBefore: [...new Set(skus.flatMap(s => (postedBySku[s] || []).filter(p => p.at < at).map(p => p.channel)))]
    };
  });
}
async function mktBuildReport(days) {
  const now = Date.now(), records = await mktRecords();
  const posted = records.map(r => r.fields || {}).filter(f => f['Status'] === 'Posted' && f['Pin ID']);
  const postedBySku = {};
  for (const f of posted) (postedBySku[String(f['EB Number'] || '').trim()] = postedBySku[String(f['EB Number'] || '').trim()] || []).push({ channel: mktChannel(f), at: Date.parse(f['Status changed']) || 0 });
  const recent = posted.filter(f => now - (Date.parse(f['Status changed']) || 0) <= MKT_REPORT_POST_DAYS * MKT_DAY_MS);
  // A few lookups at a time so the channels' rate limits aren't hit.
  const posts = [];
  for (let i = 0; i < recent.length; i += 5) {
    posts.push(...await Promise.all(recent.slice(i, i + 5).map(async f => {
      const p = { sku: f['EB Number'], channel: mktChannel(f), title: f['Pin Title'] || '', postedAt: f['Status changed'], url: f['Pin URL'] || '', type: f['Post type'] || 'New', theme: f['Theme'] || '' };
      try { p.stats = await mktPostStats(f, now); } catch (e) { p.error = e.message; }
      return p;
    })));
  }
  const [visits, orders] = await Promise.all([
    mktShopVisits(days).catch(e => ({ available: false, note: 'Couldn’t load visits: ' + e.message })),
    mktShopOrders(days, postedBySku).catch(e => ({ error: e.message }))
  ]);
  const channels = {};
  for (const ch of MKT_CHANNELS) {
    const mine = posts.filter(p => p.channel === ch), sum = k => mine.reduce((n, p) => n + ((p.stats && p.stats[k]) || 0), 0);
    channels[ch] = {
      postedInWindow: posted.filter(f => mktChannel(f) === ch && now - (Date.parse(f['Status changed']) || 0) <= days * MKT_DAY_MS).length,
      postsTracked: mine.length, views: sum('views'), saves: sum('saves'), clicks: sum('clicks'), likes: sum('likes'), comments: sum('comments'), shares: sum('shares'),
      visits: visits.available ? (visits.byChannel[ch] || { visits: 0, carts: 0, checkouts: 0 }) : null,
      orders: Array.isArray(orders) ? orders.filter(o => o.cameFrom === ch).length : null
    };
  }
  // Pieces ranked by shop visits from their posts, then by interactions across channels.
  const pieces = {};
  for (const p of posts) {
    const x = pieces[p.sku] = pieces[p.sku] || { sku: p.sku, title: p.title, channels: [], interactions: 0, views: 0, visits: 0 };
    x.channels.push(p.channel);
    const s = p.stats || {};
    x.interactions += (s.saves || 0) + (s.clicks || 0) + (s.likes || 0) + (s.comments || 0) + (s.shares || 0);
    x.views += s.views || 0;
    if (p.channel === 'Pinterest' && p.title) x.title = p.title;
  }
  if (visits.available) for (const [sku, v] of Object.entries(visits.byPiece)) if (pieces[sku]) pieces[sku].visits = v.visits;
  const top = Object.values(pieces).sort((a, b) => (b.visits - a.visits) || (b.interactions - a.interactions) || (b.views - a.views)).slice(0, 5);
  return { days, generatedAt: new Date(now).toISOString(), postDays: MKT_REPORT_POST_DAYS, channels, top, posts, visits, orders,
    connected: { Pinterest: pinConnected(), Instagram: metaConnected(), Facebook: metaConnected() } };
}
// GET /marketing/report?days=7 — the Results card on the Marketing screen.
app.get('/marketing/report', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized — visit /auth' });
  const days = Math.max(1, Math.min(90, parseInt(req.query.days || 7, 10) || 7));
  const hit = mktReportCache.get(days);
  if (hit && req.query.refresh !== '1' && Date.now() - hit.at < 60 * 60 * 1000) return res.json(hit.data);
  try {
    const data = await mktBuildReport(days);
    mktReportCache.set(days, { at: Date.now(), data });
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Weekly checklist ──
// The human part of marketing that EB Master can't do for Patti: replies, comments, Facebook
// groups, a personal post and local outreach. Ticks are shared (Server State key
// "mkt_checklist"); daily items reset each day and weekly ones each Monday, Central time.
// Approving drafts and reposting tick themselves from the queue. Each week Claude drafts a
// Facebook group post and outreach messages around an in-season piece, ready to copy.
const MKT_CHECK_KEY = 'mkt_checklist';
const MKT_CHECK_TZ = 'America/Chicago';
const MKT_CHECK_ITEMS = [
  { key: 'replies', when: 'day', label: 'Reply to comments and messages on Facebook and Instagram' },
  { key: 'comments', when: 'day', label: 'Comment on 3–5 other accounts: local shops, decorators, customers' },
  { key: 'approve', when: 'week', label: 'Approve this week’s drafts', auto: true },
  { key: 'repost', when: 'week', label: 'Check Results, then repost the top 1–2 pieces (Pick pieces)', auto: true },
  { key: 'groups', when: 'week', label: 'Post in 2–3 local Facebook groups, then answer replies' },
  { key: 'personal', when: 'week', label: 'Share one behind-the-scenes post: the workbench, a piece in progress, a craft show' },
  { key: 'outreach', when: 'week', label: 'Send 1–2 messages to a local shop, realtor or decorator' },
  { key: 'invite', when: 'week', label: 'Invite people who reacted to recent Facebook posts to like the Page',
    help: 'On Facebook (the app or Meta Business Suite), open one of this week’s Page posts and tap the reactions count. Tap Invite next to anyone who doesn’t follow the Page yet. Do the same on 2–3 posts.' },
  { key: 'answer', when: 'week', label: 'Answer any new reviews or recommendations, good or bad, with a short thank-you' },
  { key: 'newsletter', when: 'month', label: 'Send a short email newsletter: new pieces and this season’s theme', note: 'Needs the email sign-up turned on in Shopify first' },
  { key: 'events', when: 'month', label: 'Craft show or event coming up? Make a Facebook event, share it in local groups, and bring an email sign-up sheet' },
  { key: 'share', when: 'month', label: 'Ask a happy buyer if you can share their photo or kind words in a post' }
];
// Asking every buyer for a review once their piece has arrived. Google's rules: ask everyone
// (not only happy buyers) and never offer anything in return. REVIEW_LINK switches the link to
// the Google review link once the Business Profile is verified.
const MKT_REVIEW_LINK = process.env.REVIEW_LINK || 'https://www.facebook.com/789880204199643/reviews';
const MKT_REVIEW_DAYS = 45; // how far back to look for buyers not asked yet
const mktReviewCache = { at: 0, list: null };
const MKT_THANKS_CARD = 'Thank you for bringing one of my pieces home. I hope it brings you joy for years to come. I’d love to see where it landed: share a photo and tag @eternalbloomsbypatti on Instagram or Facebook.\n— Patti\nEternal Blooms by Patti · Florals that bloom forever.';
const mktCheck = { loaded: false, data: { week: '', done: {}, days: {}, drafts: null, month: '', monthDone: {}, asked: {} } };
let mktCheckDrafting = null;
// Today's date and this week's Monday in Central time, as YYYY-MM-DD.
function mktCheckDates(now = new Date()) {
  const today = now.toLocaleDateString('en-CA', { timeZone: MKT_CHECK_TZ });
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(now.toLocaleDateString('en-US', { weekday: 'short', timeZone: MKT_CHECK_TZ }));
  const t = new Date(today + 'T12:00:00Z');
  return { today, week: new Date(t - ((dow + 6) % 7) * MKT_DAY_MS).toISOString().slice(0, 10) };
}
async function mktCheckLoad() {
  if (mktCheck.loaded) return;
  const data = await airtableReq(`${AT_STATE_TBL}?maxRecords=1&filterByFormula=${encodeURIComponent(`{Key}='${MKT_CHECK_KEY}'`)}`, { source: 'checklist:load' });
  const rec = (data.records || [])[0];
  if (rec && rec.fields['Value']) { try { mktCheck.data = { ...mktCheck.data, ...JSON.parse(rec.fields['Value']) }; } catch (e) { console.warn('checklist: saved value unreadable, starting fresh'); } }
  mktCheck.loaded = true;
}
async function mktCheckSave() {
  await airtableReq(AT_STATE_TBL, { method: 'PATCH', source: 'checklist:save', body: JSON.stringify({
    performUpsert: { fieldsToMergeOn: ['Key'] },
    records: [{ fields: { 'Key': MKT_CHECK_KEY, 'Value': JSON.stringify(mktCheck.data), 'Updated': new Date().toISOString() } }]
  }) });
}
// A new week clears the weekly ticks and the daily ticks of earlier weeks.
function mktCheckRoll({ week, today }) {
  const d = mktCheck.data, month = today.slice(0, 7);
  let changed = false;
  if (d.month !== month) { d.month = month; d.monthDone = {}; changed = true; }
  if (d.week !== week) {
    d.week = week; d.done = {}; changed = true;
    for (const day of Object.keys(d.days || {})) if (day < week) delete d.days[day];
    // Review asks are kept a while past the look-back window, then dropped.
    const cutoff = new Date(Date.parse(today) - (MKT_REVIEW_DAYS + 30) * MKT_DAY_MS).toISOString().slice(0, 10);
    for (const [id, a] of Object.entries(d.asked || {})) if (String(a.at || '') < cutoff) delete d.asked[id];
  }
  return changed;
}
// Buyers to ask for a review: Shopify orders a few days after delivery (a week after shipping
// when there's no delivery scan, a day after pickup), and craft-show or direct sales recorded
// in Airtable a couple of days after the sale. Kept for 10 minutes.
async function mktReviewCandidates() {
  if (mktReviewCache.list && Date.now() - mktReviewCache.at < 10 * 60 * 1000) return mktReviewCache.list;
  const now = Date.now(), since = new Date(now - MKT_REVIEW_DAYS * MKT_DAY_MS).toISOString().slice(0, 10);
  const fields = 'name legacyResourceId cancelledAt displayFinancialStatus lineItems(first:5){nodes{sku title}} fulfillments(first:5){createdAt deliveredAt} shippingLine{title}';
  // The buyer's first name is protected customer data; without access the list still works.
  const q = extra => shopifyGraphql(`query($q:String!){orders(first:50,sortKey:CREATED_AT,reverse:true,query:$q){nodes{${fields} ${extra}}}}`, { q: 'created_at:>=' + since });
  let d = await q('billingAddress{firstName} customer{firstName}');
  if (d.errors || !d.data) d = await q('');
  if (d.errors) throw new Error('Shopify orders: ' + d.errors[0].message);
  const out = [];
  for (const o of (d.data && d.data.orders && d.data.orders.nodes) || []) {
    if (o.cancelledAt || /REFUNDED|VOIDED/.test(o.displayFinancialStatus || '')) continue;
    const items = o.lineItems.nodes.filter(l => !/^TEST/i.test(l.sku || ''));
    if (!items.length || !o.fulfillments.length) continue;
    const f = o.fulfillments[o.fulfillments.length - 1];
    const pickup = /pickup|local/i.test((o.shippingLine && o.shippingLine.title) || '');
    const ready = f.deliveredAt ? Date.parse(f.deliveredAt) + 3 * MKT_DAY_MS : Date.parse(f.createdAt) + (pickup ? 1 : 7) * MKT_DAY_MS;
    if (ready > now) continue;
    out.push({
      id: 'order:' + o.name, kind: 'online', label: 'Order ' + o.name,
      firstName: ((o.customer && o.customer.firstName) || (o.billingAddress && o.billingAddress.firstName) || '').replace(/^./, ch => ch.toUpperCase()),
      piece: items[0].title, sku: items[0].sku || '',
      when: f.deliveredAt ? 'delivered ' + f.deliveredAt.slice(0, 10) : (pickup ? 'picked up ' : 'shipped ') + f.createdAt.slice(0, 10),
      adminUrl: `https://admin.shopify.com/store/${String(SHOPIFY_STORE).replace('.myshopify.com', '')}/orders/${o.legacyResourceId}`
    });
  }
  await invEnsure();
  for (const r of invRecords()) {
    const f = r.fields || {}, sold = Date.parse(f['Date sold'] || '');
    if (f['Status'] !== 'Sold' || !sold || !f['Sales channel'] || f['Sales channel'] === 'Shopify') continue;
    if (sold < now - MKT_REVIEW_DAYS * MKT_DAY_MS || sold + 2 * MKT_DAY_MS > now) continue;
    out.push({ id: 'sale:' + r.id, kind: 'inperson', label: f['Sales channel'], firstName: '', piece: f['Draft Title'] || f['Reference name'] || 'piece', sku: f['EB Number'] || '', when: 'sold ' + f['Date sold'] });
  }
  mktReviewCache.list = out; mktReviewCache.at = now;
  return out;
}
// The message Patti copies. One short ask, the link, no incentive.
function mktReviewMessage(c) {
  const hi = c.firstName ? `Hi ${c.firstName},` : 'Hi there,';
  const piece = String(c.piece || 'piece').split(/ with | – | - /)[0].trim();
  const opener = c.kind === 'online'
    ? `this is Patti from Eternal Blooms. I hope your ${piece} arrived safely and is settling in nicely.`
    : `this is Patti from Eternal Blooms. Thank you again for taking home the ${piece}. I hope you’re enjoying it.`;
  return `${hi} ${opener} If you have a minute, would you leave a short review? It really helps other people find my little shop:\n${MKT_REVIEW_LINK}\nThank you so much.\n— Patti`;
}
// The piece the group post features: in season if possible, otherwise any piece with a photo.
// Pieces featured in the last MKT_GROUP_REPEAT_WEEKS weeks sit out while others are left.
const MKT_GROUP_REPEAT_WEEKS = 4;
async function mktCheckPiece() {
  const all = (await mktShopifyCandidates()).filter(p => p.onlineStoreUrl && p.variants.nodes[0] && p.variants.nodes[0].sku && p.media.nodes.some(m => m.image));
  const recent = (mktCheck.data.groupPieces || []).map(x => x.sku); // newest first
  const rank = p => mktFocusFit(p) ? 0 : mktFirstFit(p) ? 1 : mktAutoTheme(p) ? 2 : 3;
  const best = Math.min(4, ...all.map(rank));
  const top = all.filter(p => rank(p) === best);
  // Stay in the best tier (the holiday, then the season): a rested piece if there is one,
  // otherwise the one featured longest ago, never a piece from a later season.
  const rested = top.filter(p => !recent.includes(p.variants.nodes[0].sku));
  const pool = rested.length ? rested : top.sort((a, b) => recent.indexOf(b.variants.nodes[0].sku) - recent.indexOf(a.variants.nodes[0].sku)).slice(0, 1);
  if (!pool.length) return null;
  const p = pool[Math.floor(Math.random() * pool.length)], sku = p.variants.nodes[0].sku;
  const u = new URL(p.onlineStoreUrl);
  for (const [k, v] of Object.entries({ utm_source: 'facebook', utm_medium: 'social', utm_campaign: 'group', utm_content: sku })) u.searchParams.set(k, v);
  return { p, sku, title: p.title, url: u.toString(), image: p.media.nodes.find(m => m.image).image.url, theme: mktAutoTheme(p) };
}
async function mktCheckDraft(week) {
  const piece = await mktCheckPiece();
  const season = (mktCalendar().find(c => c.active) || {}).name || '';
  const prompt = `${PIN_VOICE_RULES}
${SOCIAL_VOICE_RULES}

Patti makes one-of-a-kind faux floral arrangements in Omaha and sells them at eternalbloomsbypatti.com. Write this week's community posts and outreach messages in Patti's own voice (first person, warm, local; mentioning Omaha is fine; at most one exclamation point per piece of text; no emoji; no hashtags; no price or sale wording). These texts follow the Facebook rules above, not the pin rules: naming Omaha or the neighborhood is welcome here.${season ? ` The season shoppers are decorating for now: ${season}.` : ''}

1. group_post: a post for local Facebook groups (community, home decor, handmade) that allow small-business posts. Conversational, not an ad: share the piece below and ask the group a simple question that invites replies (e.g. which spot they'd put it, or what they're decorating this week). 3–5 sentences, under 500 characters. No link in the text (Patti adds it only where the group allows). Sign off "— Patti".
2. group_question: a short question-only post for groups that don't allow selling. No product, no link, no mention of the shop. Something seasonal about decorating or hosting that people enjoy answering. 1–2 sentences.
3. outreach: three short first messages, each under 600 characters, starting "Hi [Name]," and signed "— Patti, Eternal Blooms by Patti (eternalbloomsbypatti.com)":
   - "Gift shop or boutique": propose a small display or a cross-promotion of each other's shops.
   - "Realtor": handmade arrangements as closing gifts for buyers.
   - "Decorator or home stager": pieces for staging or client projects.
   Friendly, specific, low-pressure; one clear ask (a quick call or stopping by).
${piece ? `\nFeatured piece (group_post only): ${piece.title}\nType: ${piece.p.productType || 'arrangement'}\nDescription: ${piece.p.description || ''}` : ''}

Return ONLY valid JSON, no code fences: {"group_post": "...", "group_question": "...", "outreach": [{"who": "Gift shop or boutique", "message": "..."}, {"who": "Realtor", "message": "..."}, {"who": "Decorator or home stager", "message": "..."}]}`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MKT_DRAFT_MODEL, max_tokens: 4000, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || 'Anthropic API error');
  const raw = claudeText(data).trim();
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  const parsed = JSON.parse(s >= 0 && e > s ? raw.slice(s, e + 1) : raw);
  return {
    week, at: new Date().toISOString(),
    piece: piece ? { sku: piece.sku, title: piece.title, url: piece.url, image: piece.image } : null,
    groupPost: String(parsed.group_post || '').trim(),
    groupQuestion: String(parsed.group_question || '').trim(),
    outreach: (Array.isArray(parsed.outreach) ? parsed.outreach : []).slice(0, 3).map(o => ({ who: String(o.who || '').trim(), message: String(o.message || '').trim() }))
  };
}
// One drafting run at a time; the result is saved for the rest of the week.
function mktCheckEnsureDrafts(week, force) {
  const d = mktCheck.data;
  if (!force && d.drafts && d.drafts.week === week) return Promise.resolve();
  if (!ANTHROPIC_API_KEY) return Promise.reject(new Error('ANTHROPIC_API_KEY not configured on server.'));
  if (!mktCheckDrafting) mktCheckDrafting = mktCheckDraft(week)
    .then(async drafts => {
      d.drafts = drafts;
      // One featured piece per week, newest first; a redraft replaces this week's.
      if (drafts.piece) d.groupPieces = [{ week, sku: drafts.piece.sku }, ...(d.groupPieces || []).filter(x => x.week !== week)].slice(0, MKT_GROUP_REPEAT_WEEKS);
      await mktCheckSave();
    })
    .finally(() => { mktCheckDrafting = null; });
  return mktCheckDrafting;
}
async function mktCheckView() {
  const dates = mktCheckDates(), d = mktCheck.data;
  const records = await mktRecords();
  const weekStart = Date.parse(dates.week + 'T00:00:00-06:00'); // close enough across DST for "this week"
  const waiting = records.filter(r => (r.fields || {})['Status'] === 'Draft').length;
  const reposts = records.filter(r => { const f = r.fields || {}; return f['Post type'] === 'Repost' && (Date.parse(f['Drafted']) || 0) >= weekStart; }).length;
  // Pieces Patti approved or skipped this week (not the automatic skips when a piece sells).
  // A backlog of drafts can't block the tick: reviewing some each week is the habit.
  const reviewed = new Set(records.map(r => r.fields || {}).filter(f => (f['Status'] === 'Approved' || (f['Status'] === 'Skipped' && !/Skipped automatically/.test(f['Notes'] || '')))
    && (Date.parse(f['Status changed']) || 0) >= weekStart).map(f => f['EB Number'])).size;
  const auto = {
    approve: { done: waiting === 0 || reviewed > 0, note: [reviewed ? `${reviewed} piece${reviewed === 1 ? '' : 's'} reviewed this week` : '', waiting ? `${waiting} draft${waiting === 1 ? '' : 's'} waiting on the To review tab` : 'Nothing waiting'].filter(Boolean).join(' · ') },
    repost: { done: reposts > 0, note: reposts ? `${reposts} repost${reposts === 1 ? '' : 's'} drafted this week` : 'No reposts drafted yet this week' }
  };
  // Outreach emails sent from the Outreach screen this week tick the outreach item.
  const orSentWeek = (orCache.records || []).filter(r => String(r.fields['Sent date'] || '') >= dates.week).length;
  if (orSentWeek) auto.outreach = { done: true, note: `${orSentWeek} outreach email${orSentWeek === 1 ? '' : 's'} sent this week` };
  const today = (d.days || {})[dates.today] || {};
  let reviews = null, reviewsError = null;
  try {
    const asked = d.asked || {};
    const all = await mktReviewCandidates();
    reviews = {
      link: MKT_REVIEW_LINK, linkIsGoogle: /google|g\.page/i.test(MKT_REVIEW_LINK),
      pending: all.filter(c => !asked[c.id]).map(c => ({ ...c, message: mktReviewMessage(c) })),
      askedCount: all.filter(c => asked[c.id] && asked[c.id].status === 'asked').length
    };
  } catch (e) { reviewsError = e.message; }
  return {
    week: dates.week, today: dates.today,
    items: MKT_CHECK_ITEMS.map(it => {
      const ticked = it.when === 'day' ? !!today[it.key] : it.when === 'month' ? !!(d.monthDone || {})[it.key] : !!d.done[it.key];
      return { ...it, done: ticked || !!(auto[it.key] && auto[it.key].done), ticked, note: auto[it.key] ? auto[it.key].note : (it.note || '') };
    }),
    month: d.month, reviews, reviewsError,
    drafts: d.drafts && d.drafts.week === dates.week ? d.drafts : null,
    thanksCard: MKT_THANKS_CARD
  };
}
// GET /marketing/checklist — this week's list; drafts the week's text on the first load.
app.get('/marketing/checklist', async (req, res) => {
  if (!AIRTABLE_TOKEN) return res.status(500).json({ error: 'AIRTABLE_TOKEN not configured on server.' });
  try {
    await mktCheckLoad();
    if (mktCheckRoll(mktCheckDates())) await mktCheckSave();
    let draftsError = null;
    if (shopifyAccessToken) await mktCheckEnsureDrafts(mktCheck.data.week).catch(e => { draftsError = e.message; });
    res.json({ ...(await mktCheckView()), draftsError });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// PATCH /marketing/checklist { item, done } — tick or untick; daily items count for today.
app.patch('/marketing/checklist', async (req, res) => {
  const { item, done, review, status } = req.body || {};
  const it = MKT_CHECK_ITEMS.find(i => i.key === item);
  if (!it && !review) return res.status(400).json({ error: 'unknown item: ' + item });
  if (review && !['asked', 'skipped', null].includes(status)) return res.status(400).json({ error: 'status must be asked, skipped or null' });
  try {
    await mktCheckLoad();
    const dates = mktCheckDates(), d = mktCheck.data;
    mktCheckRoll(dates);
    if (review) {
      d.asked = d.asked || {};
      if (status) d.asked[review] = { status, at: dates.today }; else delete d.asked[review];
    }
    else if (it.when === 'day') { d.days = d.days || {}; d.days[dates.today] = { ...(d.days[dates.today] || {}), [item]: !!done }; }
    else if (it.when === 'month') { d.monthDone = d.monthDone || {}; d.monthDone[item] = !!done; }
    else d.done[item] = !!done;
    await mktCheckSave();
    res.json(await mktCheckView());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// POST /marketing/checklist/redraft — new text for this week's group post and messages.
app.post('/marketing/checklist/redraft', async (req, res) => {
  if (!shopifyAccessToken) return res.status(401).json({ error: 'Shopify not authorized — visit /auth' });
  try {
    await mktCheckLoad();
    mktCheckRoll(mktCheckDates());
    await mktCheckEnsureDrafts(mktCheck.data.week, true);
    res.json({ ...(await mktCheckView()), draftsError: null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Outreach: personal emails to realtors, salons and sympathy partners ──────
// Contacts live in the Airtable "Contacts" table (researched by Claude, or added by hand). The
// server drafts each first email in Patti's voice with 1–2 real in-stock pieces; Patti reviews
// it on EB Master's Outreach screen and taps Send. Emails go out from her Gmail through an app
// password (GMAIL_USER + GMAIL_APP_PASSWORD), so they sit in her Sent folder and replies land in
// her inbox. Every few hours the server reads that inbox: a reply marks the contact Replied (and
// an opt-out marks it Do not contact), a bounce marks it Bounced, and a contact with no answer
// after OR_FOLLOWUP_DAYS gets one short follow-up in the same thread. The footer carries the business
// mailing address, which US anti-spam law requires.
const AT_CONTACTS_TBL = 'tblgyzcgMZHCtrBaD';
const GMAIL_USER = process.env.GMAIL_USER || 'eternalbloomsbypatti@gmail.com';
const GMAIL_APP_PASSWORD = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''); // Google shows it in groups of 4
// The PO box, built in (2026-11-03): the home street address must never go out, so a leftover
// OUTREACH_ADDRESS setting in Render is ignored. Change it here if the mailing address changes.
const OUTREACH_ADDRESS = 'PO Box 641674, Omaha, NE 68164';
const OUTREACH_FROM_NAME = process.env.OUTREACH_FROM_NAME || 'Patti, Eternal Blooms by Patti';
const OR_STATUSES = ['To research', 'Ready for review', 'Approved', 'Sent', 'Followed up', 'Replied', 'In conversation', 'Customer', 'Not interested', 'Do not contact', 'Skipped', 'Bounced'];
const OR_EDITABLE_FIELDS = ['Draft subject', 'Draft email', 'Status', 'Notes', 'Relationship', 'Interest'];
const OR_FOLLOWUP_DAYS = 10;
// Emails per day (first emails + follow-ups), ramped so a personal Gmail account that's new to
// outreach builds up slowly (2026-11-03): OR_RAMP_CAP a day for the first OR_RAMP_DAYS days after the
// first real send, then OR_DAILY_CAP. Test contacts (name contains "TEST") don't start the clock.
const OR_RAMP_DAYS = 14;
const OR_RAMP_CAP = 10;
const OR_DAILY_CAP = 20;
// Follow-ups go out one at a time, OR_FOLLOWUP_GAP_MS apart, during the day in Central time, and only
// within OR_FOLLOWUP_FRESH_MS of an inbox check, so nobody who just replied gets one.
const OR_FOLLOWUP_GAP_MS = 5 * 60 * 1000;
const OR_FOLLOWUP_FRESH_MS = 60 * 60 * 1000;
const OR_FOLLOWUP_HOURS = (process.env.OUTREACH_FOLLOWUP_HOURS || '8-18').split('-').map(Number); // [from, to) in Central time
const OR_DRAFT_BATCH = 10;        // contacts drafted per run
const OR_SWEEP_EVERY_MS = 3 * 60 * 60 * 1000;
const OR_TZ = 'America/Chicago';
const orToday = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: OR_TZ });
const orAddDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * MKT_DAY_MS).toISOString().slice(0, 10);
const orFirstName = name => String(name || '').trim().split(/\s+/)[0] || '';
const orGmailReady = () => !!(GMAIL_USER && GMAIL_APP_PASSWORD);
const orSendReady = () => orGmailReady() && !!OUTREACH_ADDRESS;

// Same caching as the marketing queue: one shared reload, 5 minutes fresh, writes patched in place.
// Rows saved while a reload runs are put back on its result (as for mktCache), and so are emails
// that went out but whose Airtable save failed (orUnsaved): either would otherwise read as unsent
// again, and Send or the follow-up would go out twice (health check, 2026-11-03).
const orCache = { records: null, at: 0, loading: null, savedDuringLoad: new Map() };
const orUnsaved = new Map(); // id → { fields, logLine } sent, but not yet saved to Airtable
const orWithUnsaved = rec => orUnsaved.has(rec.id) ? { ...rec, fields: { ...rec.fields, ...orUnsaved.get(rec.id).fields } } : rec;
async function orRecords({ force = false } = {}) {
  if (!force && orCache.records && Date.now() - orCache.at < MKT_FRESH_MS) return orCache.records;
  if (!orCache.loading) {
    orCache.loading = (async () => {
      let out = [], offset = null;
      do {
        const data = await airtableReq(`${AT_CONTACTS_TBL}?pageSize=100` + (offset ? '&offset=' + encodeURIComponent(offset) : ''));
        out = out.concat(data.records || []);
        offset = data.offset || null;
      } while (offset);
      for (const r of orCache.savedDuringLoad.values()) {
        const i = out.findIndex(x => x.id === r.id);
        if (i >= 0) out[i] = r; else out.unshift(r);
      }
      out = out.map(orWithUnsaved);
      orCache.records = out; orCache.at = Date.now();
      return out;
    })().catch(e => {
      if (!orCache.records) throw e;
      console.warn('outreach: contacts reload failed, using the last copy —', e.message);
      return orCache.records;
    }).finally(() => { orCache.loading = null; orCache.savedDuringLoad.clear(); });
  }
  return orCache.loading;
}
function orCacheUpsert(rec) {
  if (orCache.loading) orCache.savedDuringLoad.set(rec.id, rec);
  if (!orCache.records) return;
  const i = orCache.records.findIndex(r => r.id === rec.id);
  if (i >= 0) orCache.records[i] = rec; else orCache.records.unshift(rec);
}
async function orSave(id, fields, logLine) {
  if (logLine) {
    const cur = ((orCache.records || []).find(r => r.id === id) || { fields: {} }).fields['Contact log'] || '';
    fields = { ...fields, 'Contact log': (cur ? cur + '\n' : '') + orToday() + ' ' + logLine };
  }
  const rec = orWithUnsaved(await airtableReq(`${AT_CONTACTS_TBL}/${id}`, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) }));
  orCacheUpsert(rec);
  return rec;
}
// Saving after an email has gone out: the copy in memory shows it sent straight away, then
// Airtable is told. If that save fails (e.g. the monthly API cap, 2026-10-19), it's kept in
// orUnsaved and tried again every 5 minutes. Never throws: the email is out either way.
async function orSaveAfterSend(id, fields, logLine) {
  const cur = (orCache.records || []).find(r => r.id === id) || { id, fields: {} };
  orUnsaved.set(id, { fields, logLine });
  orCacheUpsert({ ...cur, fields: { ...cur.fields, ...fields } });
  return orFlushUnsaved(id);
}
async function orFlushUnsaved(id) {
  const u = orUnsaved.get(id);
  if (!u) return (orCache.records || []).find(r => r.id === id);
  try {
    const rec = await orSave(id, u.fields, u.logLine);
    if (orUnsaved.get(id) === u) orUnsaved.delete(id);
    return rec;
  } catch (e) {
    console.warn(`outreach: ${id} was emailed but saving that to Airtable failed, will retry —`, e.message);
    return (orCache.records || []).find(r => r.id === id);
  }
}
setInterval(() => { for (const id of [...orUnsaved.keys()]) orFlushUnsaved(id); }, 5 * 60 * 1000);

// In-stock pieces with a photo and a product page, each with its tracked link. Only the two tags
// the Results report groups by, so the link Patti's contact sees stays short.
function orPieceUrl(p, sku) {
  const u = new URL(p.onlineStoreUrl);
  for (const [k, v] of Object.entries({ utm_source: 'outreach', utm_content: sku })) u.searchParams.set(k, v);
  return u.toString();
}
async function orPiecePool() {
  return (await mktShopifyCandidates())
    .filter(p => p.onlineStoreUrl && p.variants.nodes[0] && p.variants.nodes[0].sku && p.media.nodes.some(m => m.image))
    .map(p => ({ p, sku: p.variants.nodes[0].sku, title: p.title, image: p.media.nodes.find(m => m.image).image.url }));
}
// How many recent emails featured each piece (EB number → count): drafts waiting for review or
// approval, plus emails sent in the last OR_ROTATE_DAYS days. The shortlist puts the least-shown
// pieces first so the same two or three don't end up in every email.
const OR_ROTATE_DAYS = 7;
function orRecentUse() {
  const since = new Date(Date.now() - OR_ROTATE_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const use = new Map();
  for (const r of orCache.records || []) {
    const f = r.fields || {};
    const recent = f['Status'] === 'Ready for review' || f['Status'] === 'Approved' || String(f['Sent date'] || '') >= since;
    if (!recent) continue;
    for (const id of f['Featured pieces'] || []) {
      const sku = ((invCache.byId.get(id) || {}).fields || {})['EB Number'];
      if (sku) use.set(sku, (use.get(sku) || 0) + 1);
    }
  }
  return use;
}
// Up to 12 pieces for the AI to choose from: what suits the segment, in-season first, and within
// that the pieces shown in the fewest recent emails.
function orShortlist(pool, segment, use = new Map()) {
  const text = x => (x.title + ' ' + (x.p.productType || '') + ' ' + (x.p.tags || []).join(' ')).toLowerCase();
  let fit = pool;
  if (segment === 'Sympathy') fit = pool.filter(x => /sympathy|memorial|cemetery|grave|headstone|remembrance/.test(text(x)));
  else if (segment === 'Realtor' || segment === 'Home stager') fit = pool.filter(x => !/wreath/.test(text(x)) || /door|porch/.test(text(x)));
  if (fit.length < 4) fit = pool;
  const shuffled = fit.slice().sort(() => Math.random() - 0.5);
  // Holiday focus pieces first, then other in-season pieces (winter after the rest), then the others.
  const rank = x => mktFocusFit(x.p) ? 0 : mktLeadSeasonFit(x.p) ? 1 : mktAutoTheme(x.p) ? 2 : 3;
  return shuffled.sort((a, b) => (rank(a) - rank(b)) || ((use.get(a.sku) || 0) - (use.get(b.sku) || 0))).slice(0, 12);
}

const OR_SEGMENT_BRIEF = {
  'Realtor': 'A real estate agent. Patti has already sold pieces to local agents for two things: staging listings (pieces that make empty or freshly painted rooms photograph warmly and never wilt between showings) and closing gifts for buyers. The natural pitch: "stage the listing with it, then leave it as the closing gift." Offer to drop a few pieces by their office.',
  'Home stager': 'A home staging company that furnishes houses for sale. Pitch pieces for their staging inventory: they look fresh in listing photos, never wilt between showings, need no care while a house sits empty, and go from one house to the next. Local agents already use Patti\'s pieces to stage listings. Offer to drop a few by so they can see the quality in person.',
  'Interior designer': 'An interior designer or decorator who furnishes clients\' homes. Pitch one-of-a-kind finishing pieces for client projects: a dining table centerpiece, a mantel or entry arrangement, a wreath for the front door, chosen to suit the room, that never need watering. Speak designer to maker: specific about colors, textures and scale. Offer to drop a few by their studio or send photos of what she has now.',
  'Salon': 'A hair salon or similar shop. Several Omaha salons already display Patti\'s pieces to brighten their front desk or stations, and some sell them for her for a commission. Ask if they would like her to drop one by to see how it looks in their space.',
  'Sympathy': 'A funeral home, church, hospice or cemetery office that serves grieving families. Be gentle and brief, with no sales language at all. Patti makes lasting memorial pieces and sympathy arrangements, including headstone arrangements, that families can keep for years. Ask if she could be someone they mention when families ask about lasting flowers, and offer to drop off a few examples and cards. Sign off "With care," then "Patti".',
  'Other': 'A local business that might display, gift or resell Patti\'s pieces. Keep the ask simple.'
};

async function orDraftEmail(rec, pool) {
  const f = rec.fields || {};
  const segment = OR_SEGMENT_BRIEF[f['Segment']] ? f['Segment'] : 'Other';
  await invEnsure().catch(() => {});
  const list = orShortlist(pool, segment, orRecentUse());
  const prompt = `${PIN_VOICE_RULES}

Write a short first email from Patti to a local business she has never contacted. Patti makes handcrafted, one-of-a-kind faux floral arrangements in Omaha and sells them at eternalbloomsbypatti.com.

Rules for this email (these override the pin rules above where they differ):
- Patti's own voice: first person, warm, plain, local. Mentioning Omaha or their neighborhood is welcome.
- Patti is the one writing, so never name her in the third person: no "handmade by Patti" or "Patti's pieces" (that touch is for pins, not her own emails). Say "I make", "my pieces".
- 70–130 words. Greet by first name ("Hi ${orFirstName(f['Name']) || 'there'},"). Sign off "Patti" on its own line (no last name, no link, no footer; those are added later).
- Mention the personal detail below naturally, in a way that shows she looked, not that she researched them. Never quote a listing price.
- Name 1 or 2 of the pieces listed below that suit them, by a short plain description (e.g. "a cream magnolia centerpiece"), not by the full product title. Links are added in a P.S. later, so don't write any URL.
- One clear, low-pressure ask. No prices, discounts, urgency, emoji or hashtags. At most one exclamation point.
- Never say "bespoke", "made to order", "custom" (except Omaha-area outdoor planters), "weatherproof", "fake", "plastic" or "small batches".
- Subject line: under 60 characters, specific and plain, sentence case, no exclamation point (e.g. "Closing gifts for your Gretna buyers").

Who they are: ${OR_SEGMENT_BRIEF[segment]}
Name: ${f['Name'] || ''}
Business: ${f['Business'] || ''}
Area: ${f['Area'] || ''}
Personal detail: ${f['Personal hook'] || '(none)'}

${mktFocus() && segment !== 'Sympathy' ? `It's the ${mktFocus().theme} season: when one of the ${mktFocus().theme} pieces below suits them, choose it first (and mention it as ${mktAfterChristmas() ? 'winter decor that can stay out after the holidays' : 'ready for the holidays'}).\n\n` : ''}Pieces in stock (choose by number):
${list.map((x, i) => `${i + 1}. ${x.title} (${x.p.productType || 'arrangement'}): ${String(x.p.description || '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')}

Return ONLY valid JSON, no code fences: {"subject": "...", "body": "...", "pieces": [numbers]}`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MKT_DRAFT_MODEL, max_tokens: 4000, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || 'Anthropic API error');
  const raw = claudeText(data).trim();
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  const parsed = JSON.parse(s >= 0 && e > s ? raw.slice(s, e + 1) : raw);
  const picked = [...new Set((Array.isArray(parsed.pieces) ? parsed.pieces : []).map(n => list[Number(n) - 1]).filter(Boolean))].slice(0, 2);
  const ps = picked.length ? `\n\nP.S. ${picked.length > 1 ? 'Here are the two I mentioned' : 'Here\'s the one I mentioned'}:\n` + picked.map(x => `${x.title}: ${orPieceUrl(x.p, x.sku)}`).join('\n') : '';
  await invEnsure().catch(() => {});
  const invIds = picked.map(x => (invFindBySku(x.sku)[0] || {}).id).filter(Boolean);
  return {
    'Draft subject': String(parsed.subject || '').trim().slice(0, 120),
    'Draft email': orWithSignature(String(parsed.body || '').trim()) + ps,
    'Featured pieces': invIds,
    'Status': 'Ready for review'
  };
}

// Drafts new contacts (an email address and no status yet), a batch at a time, one run at once.
// A contact whose draft failed waits an hour before the next try: every app open starts a run, and
// each try is a Claude call (health check, 2026-11-03).
let orDrafting = null, orDraftError = null;
const orDraftFailedAt = new Map(); // id → time of the last failed draft
const OR_DRAFT_RETRY_MS = 60 * 60 * 1000;
// Statuses that mean this address has already been emailed (or bounced) on some row.
const OR_CONTACTED = ['Sent', 'Followed up', 'Replied', 'In conversation', 'Customer', 'Not interested', 'Bounced'];
function orDraftNew() {
  if (orDrafting || !ANTHROPIC_API_KEY || !shopifyAccessToken) return orDrafting;
  orDrafting = (async () => {
    const todo = (await orRecords()).filter(r => r.fields['Email'] && !r.fields['Status'] && !(Date.now() - (orDraftFailedAt.get(r.id) || 0) < OR_DRAFT_RETRY_MS)).slice(0, OR_DRAFT_BATCH);
    if (!todo.length) return;
    const pool = await orPiecePool();
    for (const rec of todo) {
      if (orSuppressed(rec.fields['Email'])) { await orSave(rec.id, { 'Status': 'Do not contact' }, 'not drafted: this address unsubscribed earlier'); continue; }
      // The same address added twice: don't pitch someone again who already has the first email.
      const key = orEmailKey(rec.fields['Email']);
      const dup = (orCache.records || []).find(r => r.id !== rec.id && orEmailKey(r.fields['Email']) === key && OR_CONTACTED.includes(r.fields['Status']));
      if (dup) { await orSave(rec.id, { 'Status': 'Skipped' }, `not drafted: this address is already on ${dup.fields['Name'] || 'another'} row (${dup.fields['Status']})`); continue; }
      try { await orSave(rec.id, await orDraftEmail(rec, pool), 'first email drafted'); orDraftError = null; orDraftFailedAt.delete(rec.id); }
      catch (e) { orDraftError = e.message; orDraftFailedAt.set(rec.id, Date.now()); console.warn(`outreach: drafting for ${rec.fields['Name']} failed —`, e.message); if (/credit|billing|authentication/i.test(e.message)) break; }
    }
  })().catch(e => { orDraftError = e.message; console.warn('outreach: drafting stopped —', e.message); })
    .finally(() => { orDrafting = null; });
  return orDrafting;
}

// ── Email finder (Hunter.io) ──
// A contact researched without an email (Status "To research") but with a website gets looked up
// on Hunter once. Only an address Hunter actually found published on a web page is used, never a
// guessed pattern (first.last@…), even one Hunter calls verified, and never one seen only in a
// search engine's results: bounces from Patti's own Gmail would hurt every email she sends. A find
// fills Email + Source and clears Status, so the contact is drafted like any other. "Email lookup"
// holds the date either way, so a site is never paid for twice (clear it in Airtable to try again).
// The free plan's monthly lookups (50 in 2026-11) are checked on Hunter first, and no more than
// OR_HUNTER_PER_DAY go out a day.
const HUNTER_API_KEY = (process.env.HUNTER_API_KEY || '').trim();
const OR_HUNTER_PER_DAY = 5;
const OR_HUNTER_EVERY_MS = 6 * 60 * 60 * 1000;
// Sites that host many businesses: a lookup there finds the platform's own addresses, not theirs.
const OR_HUNTER_SHARED_HOSTS = ['houzz.com', 'facebook.com', 'instagram.com', 'google.com', 'goo.gl', 'linktr.ee', 'yelp.com', 'bbb.org', 'zillow.com', 'realtor.com', 'homes.com', 'linkedin.com', 'nextdoor.com', 'tiktok.com', 'pinterest.com', 'wixsite.com', 'squarespace.com', 'godaddysites.com', 'weebly.com', 'business.site', 'square.site', 'vagaro.com', 'styleseat.com', 'booksy.com', 'glossgenius.com', 'legacy.com', 'tributearchive.com'];
// Above this many addresses on one domain it's a big organisation (a brokerage, a hospital), where
// a general inbox reaches the wrong people: only the contact's own address is used there.
const OR_HUNTER_SMALL_ORG = 15;
function orHunterDomain(website) {
  let host = '';
  try { host = new URL(/^https?:\/\//i.test(website) ? website : 'https://' + website).hostname.toLowerCase(); } catch { return ''; }
  host = host.replace(/^www\./, '');
  if (!host.includes('.') || OR_HUNTER_SHARED_HOSTS.some(d => host === d || host.endsWith('.' + d))) return '';
  return host;
}
async function orHunterGet(path, params) {
  const u = new URL('https://api.hunter.io/v2/' + path);
  for (const [k, v] of Object.entries({ ...params, api_key: HUNTER_API_KEY })) u.searchParams.set(k, v);
  const r = await fetch(u);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Hunter: ' + (((body.errors || [])[0] || {}).details || r.status));
  return body;
}
// A source counts only if it's a real page that still shows the address. Hunter sometimes lists a
// search results page instead (google.com/search?q=site:linkedin.com …, 2026-11-18): the address was
// seen in a snippet, but nobody can open the page it came from, so it's treated as unproven.
const OR_HUNTER_SEARCH_HOST = /(^|\.)(google|bing|duckduckgo|yahoo|yandex|baidu|ask|ecosia|startpage)\.[a-z.]+$/i;
function orHunterRealSource(src) {
  if (!src || !src.uri || src.still_on_page === false) return false;
  try { return !OR_HUNTER_SEARCH_HOST.test(new URL(src.uri).hostname); } catch { return false; }
}
// Picks the address to use from a domain search, or null. Exported for the tests.
function orHunterPick(rec, data) {
  const emails = ((data && data.emails) || []).map(e => e && { ...e, sources: (e.sources || []).filter(orHunterRealSource) })
    .filter(e => e && e.value && e.sources.length && ((e.verification || {}).status !== 'invalid'));
  if (!emails.length) return null;
  const words = String(rec.fields['Name'] || '').toLowerCase().split(/[^a-z]+/).filter(w => w.length > 1);
  const first = words[0] || '', last = words.length > 1 ? words[words.length - 1] : '';
  const isPerson = e => {
    const fn = String(e.first_name || '').toLowerCase(), ln = String(e.last_name || '').toLowerCase(), local = e.value.split('@')[0].toLowerCase();
    if (last) return (ln === last && (!fn || fn === first || fn[0] === first[0])) || (last.length > 2 && local.includes(last) && local.includes(first[0]));
    return !!first && (fn === first || local === first);
  };
  const best = list => list.sort((a, b) => (b.confidence || 0) - (a.confidence || 0))[0];
  const own = best(emails.filter(isPerson));
  if (own) return { email: own.value, source: own.sources[0].uri, how: 'their own address' };
  const total = ((data.meta || {}).results) || emails.length;
  if (total > OR_HUNTER_SMALL_ORG) return null;
  const general = best(emails.filter(e => e.type === 'generic'));
  return general ? { email: general.value, source: general.sources[0].uri, how: 'the business\'s general address' } : null;
}
let orHunting = null, orHunterLast = null; // { at, looked, found, used, available, error }
function orHunterDue() {
  return (orCache.records || []).filter(r => r.fields['Status'] === 'To research' && !r.fields['Email'] && !r.fields['Email lookup'] && orHunterDomain(r.fields['Website'] || ''));
}
function orFindEmails() {
  if (orHunting || !HUNTER_API_KEY || !AIRTABLE_TOKEN) return orHunting;
  orHunting = (async () => {
    const records = await orRecords();
    const today = orToday();
    const doneToday = records.filter(r => r.fields['Email lookup'] === today).length;
    const todo = orHunterDue().slice(0, Math.max(0, OR_HUNTER_PER_DAY - doneToday));
    const out = { at: new Date().toISOString(), looked: 0, found: 0 };
    const acct = (await orHunterGet('account', {})).data || {};
    const s = ((acct.requests || {}).searches) || {};
    out.used = s.used || 0; out.available = s.available || 0;
    for (const rec of todo) {
      if (out.used >= out.available) { out.error = 'This month\'s free lookups are used up; more on ' + (acct.reset_date || 'the 1st') + '.'; break; }
      const domain = orHunterDomain(rec.fields['Website']);
      const body = await orHunterGet('domain-search', { domain, limit: 10 });
      const data = { ...(body.data || {}), meta: body.meta };
      out.looked++; if ((data.emails || []).length) out.used++;
      const pick = orHunterPick(rec, data);
      const dup = pick && (orCache.records || []).find(r => r.id !== rec.id && orEmailKey(r.fields['Email']) === orEmailKey(pick.email));
      if (pick && !dup) {
        out.found++;
        const note = `Email found by Hunter on ${pick.source} (${pick.how}).`;
        await orSave(rec.id, { 'Email': pick.email, 'Source': pick.source, 'Status': null, 'Email lookup': today, 'Notes': [rec.fields['Notes'], note].filter(Boolean).join('\n') }, `email found on Hunter (${domain}): ${pick.email}`);
      } else {
        await orSave(rec.id, { 'Email lookup': today }, dup ? `Hunter found ${pick.email}, already on ${dup.fields['Name'] || 'another'} row` : `Hunter: no published email on ${domain}`);
      }
    }
    orHunterLast = out;
    if (out.found) orDraftNew();
    return out;
  })().catch(e => { orHunterLast = { at: new Date().toISOString(), error: e.message }; console.warn('outreach: email lookup failed —', e.message); return orHunterLast; })
    .finally(() => { orHunting = null; });
  return orHunting;
}
setInterval(() => { orFindEmails(); }, OR_HUNTER_EVERY_MS);

// ── Gmail ──
let orMailer = null;
function orTransport() {
  if (!orMailer) orMailer = require('nodemailer').createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD } });
  return orMailer;
}
// Every email carries a personal unsubscribe link (and Gmail's own Unsubscribe button, through the
// List-Unsubscribe headers). The link is signed, so nobody can opt out someone else by guessing.
const OR_PUBLIC_URL = (SERVER_URL || 'https://eb-shopify-server.onrender.com').replace(/\/$/, '');
const OR_UNSUB_KEY = process.env.OUTREACH_SECRET || crypto.createHash('sha256').update('eb-outreach-unsub:' + (AIRTABLE_TOKEN || '')).digest('hex');
const orUnsubToken = id => crypto.createHmac('sha256', OR_UNSUB_KEY).update(String(id)).digest('hex').slice(0, 24);
const orUnsubUrl = id => `${OR_PUBLIC_URL}/outreach/unsubscribe?c=${encodeURIComponent(id)}&t=${orUnsubToken(id)}`;
const orFooterLines = () => ['Eternal Blooms by Patti · eternalbloomsbypatti.com', OUTREACH_ADDRESS];
// The shop's name and address under Patti's sign-off, like a business signature, linked (and tracked)
// in the HTML email. Added when drafting, and at sending for drafts written before 2026-11-03.
const OR_SITE = 'eternalbloomsbypatti.com';
const orSiteUrl = where => `https://${OR_SITE}/?utm_source=outreach&utm_content=${where}`;
const orSiteLink = (where, color) => `<a href="${orEsc(orSiteUrl(where))}" style="color:${color}">${OR_SITE}</a>`;
function orWithSignature(text) {
  const lines = String(text || '').split('\n');
  if (lines.some(l => l.trim().toLowerCase() === OR_SITE)) return text;
  const ps = lines.findIndex(l => /^P\.?S\./i.test(l.trim()));
  const end = ps >= 0 ? ps : lines.length;
  let at = -1;
  for (let i = end - 1; i >= 0; i--) if (/^patti[.,]?$/i.test(lines[i].trim())) { at = i + 1; break; }
  if (at < 0) { at = end; while (at > 0 && !lines[at - 1].trim()) at--; }
  lines.splice(at, 0, 'Eternal Blooms by Patti', OR_SITE);
  return lines.join('\n');
}
const orFooter = id => `\n\n--\n${orFooterLines().join('\n')}\nDon't want emails from me? Unsubscribe: ${id ? orUnsubUrl(id) : '(a personal link is added to each email)'}`;
// An address that opted out on any contact row is never emailed again, even if it's added anew.
const orEmailKey = e => String(e || '').trim().toLowerCase();
const orSuppressed = email => !!email && (orCache.records || []).some(r => orEmailKey(r.fields['Email']) === orEmailKey(email) && (r.fields['Opted out'] || r.fields['Status'] === 'Do not contact'));
async function orOptOut(id, how) {
  const rec = (await orRecords()).find(r => r.id === id);
  if (!rec) return null;
  const today = orToday(), key = orEmailKey(rec.fields['Email']);
  const rows = (orCache.records || []).filter(r => r.id === id || (key && orEmailKey(r.fields['Email']) === key));
  for (const r of rows) if (!r.fields['Opted out']) await orSave(r.id, { 'Status': 'Do not contact', 'Opted out': today, 'Follow-up due': null }, `unsubscribed (${how})`);
  return rec;
}
const orSent = { day: '', n: 0 };
// The count starts from the Contact log, so a restart (every deploy) doesn't hand out another 25.
function orSentToday(day) {
  const re = new RegExp(`^${day} (first email sent|follow-up sent)$`, 'gm');
  return (orCache.records || []).reduce((n, r) => n + (String(r.fields['Contact log'] || '').match(re) || []).length, 0) + orUnsaved.size;
}
function orDailyCap() {
  const first = (orCache.records || []).filter(r => r.fields['Sent date'] && !/TEST/.test(r.fields['Name'] || ''))
    .map(r => r.fields['Sent date']).sort()[0];
  if (!first) return OR_RAMP_CAP;
  const days = Math.round((Date.parse(orToday() + 'T12:00:00Z') - Date.parse(first + 'T12:00:00Z')) / MKT_DAY_MS);
  return days < OR_RAMP_DAYS ? OR_RAMP_CAP : OR_DAILY_CAP;
}
function orSentCount() {
  const day = orToday();
  if (orSent.day !== day) { orSent.day = day; orSent.n = orSentToday(day); }
  return orSent.n;
}
function orCountSend() {
  const cap = orDailyCap();
  if (orSentCount() >= cap) throw new Error(`Already sent ${cap} emails today. The rest can go tomorrow.`);
  orSent.n++;
}
// The same email as a simple HTML page, so a piece's line ("Title: link") shows as its photo,
// tappable through to the product page (a bare link on a phone, Patti's test 2026-11-02). The
// plain text goes along too, for mail apps that don't show HTML.
const orEsc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function orHtml(text, pool, id) {
  const byUrl = new Map(pool.map(x => [x.p.onlineStoreUrl.split('?')[0], x]));
  const linkify = line => orEsc(line).replace(/https?:\/\/[^\s<]+/g, u => `<a href="${u}" style="color:#8a5a5d">${u}</a>`);
  const blocks = String(text || '').replace(/\r/g, '').split(/\n{2,}/).map(para => {
    const lines = para.split('\n');
    const pieces = [], rest = [];
    for (const line of lines) {
      const m = line.match(/^(.+?):\s+(https?:\/\/\S+)$/);
      const x = m && byUrl.get(m[2].split('?')[0]);
      if (x) pieces.push(`<a href="${orEsc(m[2])}" style="display:inline-block;width:46%;max-width:240px;margin:0 2% 14px 0;vertical-align:top;text-decoration:none;color:#5b5248"><img src="${orEsc(orImg600(x.image))}" alt="${orEsc(m[1])}" width="240" style="display:block;width:100%;height:auto;border:0;border-radius:8px"><span style="display:block;font-size:13px;line-height:1.35;margin-top:6px">${orEsc(m[1])}</span></a>`);
      else if (line.trim().toLowerCase() === OR_SITE) rest.push(orSiteLink('signature', '#8a5a5d'));
      else rest.push(linkify(line));
    }
    return (rest.length ? `<p style="margin:0 0 14px">${rest.join('<br>')}</p>` : '') + (pieces.length ? `<div>${pieces.join('')}</div>` : '');
  });
  const foot = [...orFooterLines().map(orEsc).map((l, i) => i === 0 ? l.replace(OR_SITE, orSiteLink('footer', '#817365')) : l), `Don't want emails from me? <a href="${orEsc(orUnsubUrl(id))}" style="color:#817365">Unsubscribe</a>`].join('<br>');
  return `<div style="font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:1.55;color:#2b2622;max-width:560px">${blocks.join('')}<p style="margin:22px 0 0;font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#817365">${foot}</p></div>`;
}
const orImg600 = url => /^https:\/\/cdn\.shopify\.com\//.test(url) ? url + (url.includes('?') ? '&' : '?') + 'width=600' : url;
async function orSendMail({ id, to, subject, text, inReplyTo }) {
  if (!orSendReady()) throw new Error(!orGmailReady() ? 'Gmail isn\'t connected yet (GMAIL_APP_PASSWORD).' : 'The email footer has no mailing address.');
  if (orSuppressed(to)) throw new Error(`${to} unsubscribed, so nothing was sent.`);
  text = orWithSignature(text);
  orCountSend();
  const pool = shopifyAccessToken ? await orPiecePool().catch(() => []) : [];
  const info = await orTransport().sendMail({
    from: { name: OUTREACH_FROM_NAME, address: GMAIL_USER }, to, subject, text: text + orFooter(id), html: orHtml(text, pool, id),
    headers: { 'List-Unsubscribe': `<${orUnsubUrl(id)}>, <mailto:${GMAIL_USER}?subject=unsubscribe>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {})
  });
  return info.messageId;
}

// The text of a reply without the quoted email below it.
function orReplyText(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const cut = lines.findIndex(l => /^On .+wrote:\s*$/.test(l) || /^-{2,}\s*Original Message/i.test(l) || /^From: /.test(l) || /^>/.test(l));
  return (cut >= 0 ? lines.slice(0, cut) : lines).join('\n').trim().slice(0, 600);
}
const OR_OPT_OUT = /\b(unsubscribe|remove me|take me off|stop (e-?mailing|contacting|sending)|do not (e-?mail|contact)|don'?t (e-?mail|contact) me)\b/i;
const OR_NOT_INTERESTED = /\b(not interested|no thanks?|no,? thank you|we'?re all set|pass on this)\b/i;
function orPlainPart(node) {
  if (!node) return null;
  if (/^text\/plain$/i.test(node.type || '') && node.disposition !== 'attachment') return node.part || '1';
  for (const c of node.childNodes || []) { const p = orPlainPart(c); if (p) return p; }
  return null;
}
async function orReadPart(client, uid, part) {
  const { content } = await client.download(String(uid), part, { uid: true });
  const chunks = [];
  for await (const c of content) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

// Reads the inbox for replies and bounces, then sends follow-ups that are due.
let orSweeping = null, orLastSweep = null;
// Contacts followed up this long after the first email are no longer looked for in the inbox:
// nothing closed them, so every one was searched every 3 hours for ever.
const OR_STOP_CHECKING_DAYS = 45;
// Bounce emails already read: only newer ones are fetched (a restart reads them all once more).
let orBounceLastUid = 0;
// Does a bounce message name this address? Whole address only: bob@x.com isn't in jimbob@x.com.
function orMentions(text, key) {
  for (let i = text.indexOf(key); i >= 0; i = text.indexOf(key, i + 1)) {
    if (!/[a-z0-9._%+-]/.test(text[i - 1] || '') && !/^(\.?[a-z0-9-])/.test(text.slice(i + key.length, i + key.length + 2))) return true;
  }
  return false;
}
// A reply in the email's thread from a different address (2026-11-17): looked up by subject, then
// kept only if its headers point back at the first email's Message ID. Gmail's IMAP doesn't reliably
// search References / In-Reply-To directly, so the subject narrows it and the headers confirm it. A
// plain "Re: <subject>" with no such headers counts only when no other open contact has that subject.
const orBaseSubject = s => String(s || '').replace(/^\s*((re|fwd?|aw)\s*:\s*)+/i, '').trim();
async function orThreadReply(client, r, since, open) {
  const f = r.fields, msgId = String(f['Message ID'] || '').trim(), subject = orBaseSubject(f['Draft subject']);
  if (!subject) return null;
  const uids = (await client.search({ subject, since }, { uid: true })) || [];
  if (!uids.length) return null;
  const shared = open.some(o => o.id !== r.id && orBaseSubject(o.fields['Draft subject']).toLowerCase() === subject.toLowerCase());
  for (const uid of uids.slice().reverse()) { // newest first
    const msg = await client.fetchOne(String(uid), { envelope: true, headers: ['references', 'in-reply-to'] }, { uid: true });
    const from = orEmailKey(((((msg && msg.envelope) || {}).from || [])[0] || {}).address);
    if (!from || from === orEmailKey(GMAIL_USER) || /^(mailer-daemon|postmaster)@/.test(from)) continue;
    const headers = msg.headers ? msg.headers.toString('utf8') : '';
    const inThread = !!msgId && headers.includes(msgId);
    const sameSubject = orBaseSubject((msg.envelope || {}).subject).toLowerCase() === subject.toLowerCase();
    if (inThread || (sameSubject && !shared)) return { uid, from };
  }
  return null;
}
function orSweep() {
  if (orSweeping || !orGmailReady() || !AIRTABLE_TOKEN) return orSweeping;
  orSweeping = (async () => {
    const out = { replies: 0, bounces: 0, followUps: 0, errors: [] };
    const records = await orRecords({ force: true });
    const stopBefore = orAddDays(orToday(), -OR_STOP_CHECKING_DAYS);
    const open = records.filter(r => r.fields['Email'] && (r.fields['Status'] === 'Sent' || (r.fields['Status'] === 'Followed up' && (r.fields['Sent date'] || '') >= stopBefore)));
    const unchecked = new Set(); // contacts whose replies couldn't be read this time
    if (open.length) {
      const { ImapFlow } = require('imapflow');
      const client = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }, logger: false });
      // A dropped connection is reported as an 'error' event; with no listener it crashed the server.
      client.on('error', e => console.warn('outreach: inbox connection error —', e.message));
      let lock = null;
      try {
        await client.connect();
        lock = await client.getMailboxLock('INBOX');
        for (const r of open) try {
          const f = r.fields, since = new Date(Date.parse(f['Sent date'] || orToday()) - MKT_DAY_MS);
          let uids = await client.search({ from: orEmailKey(f['Email']), since }, { uid: true });
          let replyFrom = '';
          // Someone else may answer for them (an assistant, the office manager, a second address).
          if (!uids || !uids.length) {
            const hit = await orThreadReply(client, r, since, open);
            if (hit) { uids = [hit.uid]; replyFrom = hit.from; }
          }
          if (!uids || !uids.length) continue;
          const uid = uids[uids.length - 1];
          const msg = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
          const part = orPlainPart(msg && msg.bodyStructure);
          const text = part ? orReplyText(await orReadPart(client, uid, part)) : '';
          const status = OR_OPT_OUT.test(text) ? 'Do not contact' : OR_NOT_INTERESTED.test(text) ? 'Not interested' : 'Replied';
          const reply = (replyFrom ? `(from ${replyFrom})\n` : '') + (text || '(no text)');
          await orSave(r.id, { 'Status': status, 'Replied date': orToday(), 'Reply': reply, 'Follow-up due': null, ...(status === 'Do not contact' ? { 'Opted out': orToday() } : {}) }, (status === 'Replied' ? 'replied' : `replied (${status.toLowerCase()})`) + (replyFrom ? ` from ${replyFrom}` : ''));
          out.replies++;
        } catch (e) {
          // One unreadable message no longer ends the whole check; that contact just gets no follow-up this time.
          unchecked.add(r.id); out.errors.push(`${r.fields['Name']}: ${e.message}`);
        }
        // Bounces come from Google's mailer daemon and name the address that failed.
        const oldest = open.reduce((m, r) => Math.min(m, Date.parse(r.fields['Sent date'] || orToday())), Date.now());
        const bounceQuery = { from: 'mailer-daemon', since: new Date(oldest - MKT_DAY_MS) };
        if (orBounceLastUid) bounceQuery.uid = `${orBounceLastUid + 1}:*`;
        const bounceUids = ((await client.search(bounceQuery, { uid: true })) || []).filter(uid => uid > orBounceLastUid);
        let bounceOk = true; // after a failure, later ones are read again next time too
        for (const uid of bounceUids) {
          try {
            const msg = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
            const part = orPlainPart(msg && msg.bodyStructure);
            const text = part ? (await orReadPart(client, uid, part)).toLowerCase() : '';
            for (const r of open.filter(r => orMentions(text, orEmailKey(r.fields['Email'])))) {
              if (((orCache.records || []).find(x => x.id === r.id) || r).fields['Status'] === 'Bounced') continue;
              await orSave(r.id, { 'Status': 'Bounced', 'Follow-up due': null }, 'email bounced');
              out.bounces++;
            }
            if (bounceOk) orBounceLastUid = Math.max(orBounceLastUid, uid);
          } catch (e) { bounceOk = false; out.errors.push(`bounce ${uid}: ${e.message}`); }
        }
      } finally { if (lock) lock.release(); await client.logout().catch(() => client.close()); }
    }
    // The inbox is read: follow-ups may go out for the next hour, one at a time.
    orFollowCtx = { at: Date.now(), unchecked };
    const fu = await orFollowUpNext();
    if (fu && fu.sent) out.followUps++;
    if (fu && fu.error) out.errors.push(fu.error);
    orLastSweep = { at: new Date().toISOString(), ...out };
    return orLastSweep;
  })().catch(e => { orLastSweep = { at: new Date().toISOString(), error: e.message }; console.warn('outreach: inbox check failed —', e.message); return orLastSweep; })
    .finally(() => { orSweeping = null; });
  return orSweeping;
}
// One follow-up, in the same thread, for a first email nobody answered: the next one due.
let orFollowCtx = { at: 0, unchecked: new Set() }, orFollowing = false;
// Follow-ups wait for a working day: not weekends, and not the holidays below, when a nudge
// lands in a closed office's inbox and sinks (2026-11-20: 18 were due on Black Friday). A due
// follow-up simply goes out on the next allowed day.
const OR_NO_FOLLOWUP_DAYS = ['2026-11-26', '2026-11-27', '2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01'];
function orFollowUpDay(now = new Date()) {
  const dow = now.toLocaleDateString('en-US', { weekday: 'short', timeZone: OR_TZ });
  return dow !== 'Sat' && dow !== 'Sun' && !OR_NO_FOLLOWUP_DAYS.includes(orToday(now));
}
function orFollowUpHour() {
  const h = Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: OR_TZ })) % 24;
  return orFollowUpDay() && h >= OR_FOLLOWUP_HOURS[0] && h < OR_FOLLOWUP_HOURS[1];
}
async function orFollowUpNext() {
  if (orFollowing || !orSendReady() || Date.now() - orFollowCtx.at > OR_FOLLOWUP_FRESH_MS || !orFollowUpHour()) return null;
  const today = orToday();
  const r = (orCache.records || []).map(orWithUnsaved).find(r => r.fields['Status'] === 'Sent' && r.fields['Follow-up due'] && r.fields['Follow-up due'] <= today && r.fields['Message ID'] && !orFollowCtx.unchecked.has(r.id));
  if (!r) return null;
  orFollowing = true;
  try {
    await invEnsure().catch(() => {}); // to tell which pieces the first email showed (empty just after a restart)
    const pool = shopifyAccessToken ? await orPiecePool().catch(() => []) : [];
    const f = r.fields;
    const featured = new Set((f['Featured pieces'] || []).map(id => ((invCache.byId.get(id) || {}).fields || {})['EB Number']));
    const fresh = orShortlist(pool.filter(x => !featured.has(x.sku)), f['Segment'], orRecentUse())[0];
    const text = orFollowUpText(f, fresh);
    const subject = /^re:/i.test(f['Draft subject'] || '') ? f['Draft subject'] : 'Re: ' + (f['Draft subject'] || 'my note');
    await orSendMail({ id: r.id, to: f['Email'], subject, text, inReplyTo: f['Message ID'] });
    await orSaveAfterSend(r.id, { 'Status': 'Followed up', 'Follow-up due': null }, 'follow-up sent');
    return { sent: true };
  } catch (e) {
    if (/Already sent/.test(e.message)) orFollowCtx.at = 0; // today's limit is reached: wait for tomorrow's inbox check
    return { error: `${r.fields['Name']}: ${e.message}` };
  } finally { orFollowing = false; }
}
setInterval(() => { orFollowUpNext().catch(e => console.warn('outreach: follow-up failed —', e.message)); }, OR_FOLLOWUP_GAP_MS);
function orFollowUpText(f, piece) {
  const hi = `Hi ${orFirstName(f['Name']) || 'there'},`;
  const link = piece ? `\n${piece.title}: ${orPieceUrl(piece.p, piece.sku)}\n` : '';
  if (f['Segment'] === 'Sympathy') return `${hi}\n\nI wanted to make sure my earlier note reached you. If families ever ask about flowers that last, I'd be glad to help, and I'm happy to drop off a few examples and cards whenever it suits you.\n\nWith care,\nPatti`;
  return `${hi}\n\nJust making sure my note reached you. Here's one I finished recently, in case it gives you a better feel for my work:\n${link}\nNo pressure at all. If it's ever useful, I'm happy to drop a few pieces by.\n\nPatti`;
}

// What the screen shows: the contacts, plus a picture and link for each featured piece.
async function orView() {
  const records = await orRecords();
  await invEnsure().catch(() => {});
  const pool = shopifyAccessToken ? await orPiecePool().catch(() => []) : [];
  const bySku = new Map(pool.map(x => [x.sku, x]));
  const pieces = {};
  for (const r of records) for (const id of r.fields['Featured pieces'] || []) {
    if (pieces[id]) continue;
    const sku = ((invCache.byId.get(id) || {}).fields || {})['EB Number'] || '';
    const x = bySku.get(sku);
    pieces[id] = { sku, title: x ? x.title : sku, image: x ? x.image : '', url: x ? x.p.onlineStoreUrl : '', inStock: !!x };
  }
  return {
    records, pieces,
    gmail: { connected: orGmailReady(), address: GMAIL_USER, footerAddress: !!OUTREACH_ADDRESS, ready: orSendReady() },
    drafting: !!orDrafting, draftError: orDraftError, lastCheck: orLastSweep,
    sendLimit: { cap: orDailyCap(), sentToday: orSentCount() },
    footer: orFooter(), followUpDays: OR_FOLLOWUP_DAYS,
    emailFinder: HUNTER_API_KEY ? { ...(orHunterLast || {}), running: !!orHunting, waiting: orHunterDue().length } : null
  };
}

// GET /outreach/queue — contacts for the review screen; starts drafting any new ones.
app.get('/outreach/queue', async (req, res) => {
  if (!AIRTABLE_TOKEN) return res.status(500).json({ error: 'AIRTABLE_TOKEN not configured on server.' });
  try {
    await orRecords({ force: req.query.refresh === '1' });
    orDraftNew();
    orFindEmails();
    res.json(await orView());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// PATCH /outreach/contacts/:id { fields } — edit the draft, skip, or set where things stand.
app.patch('/outreach/contacts/:id', async (req, res) => {
  const fields = (req.body && req.body.fields) || {};
  const bad = Object.keys(fields).filter(k => !OR_EDITABLE_FIELDS.includes(k));
  if (bad.length) return res.status(400).json({ error: 'not editable: ' + bad.join(', ') });
  if (fields['Status'] && !OR_STATUSES.includes(fields['Status'])) return res.status(400).json({ error: 'unknown status: ' + fields['Status'] });
  try {
    const log = fields['Status'] ? 'marked ' + fields['Status'].toLowerCase() : null;
    if (fields['Status'] && !['Sent', 'Followed up'].includes(fields['Status'])) fields['Follow-up due'] = null;
    res.json(await orSave(req.params.id, fields, log));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// POST /outreach/contacts/:id/redraft — a fresh first email for this contact.
app.post('/outreach/contacts/:id/redraft', async (req, res) => {
  if (!ANTHROPIC_API_KEY || !shopifyAccessToken) return res.status(500).json({ error: 'Drafting needs ANTHROPIC_API_KEY and the Shopify connection.' });
  try {
    const rec = (await orRecords()).find(r => r.id === req.params.id);
    if (!rec) return res.status(404).json({ error: 'contact not found' });
    res.json(await orSave(rec.id, await orDraftEmail(rec, await orPiecePool()), 'first email redrafted'));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// POST /outreach/contacts/:id/send { subject, body } — saves Patti's final text, then sends it.
const orSending = new Set();
app.post('/outreach/contacts/:id/send', async (req, res) => {
  const id = req.params.id;
  if (orSending.has(id)) return res.status(409).json({ error: 'Already sending this one.' });
  orSending.add(id);
  try {
    const rec = (await orRecords()).find(r => r.id === id);
    if (!rec) return res.status(404).json({ error: 'contact not found' });
    const f = rec.fields;
    if (!['Ready for review', 'Approved'].includes(f['Status'])) return res.status(409).json({ error: `This contact is ${f['Status'] || 'not drafted yet'}, so nothing was sent.` });
    if (!f['Email']) return res.status(400).json({ error: 'No email address for this contact.' });
    const subject = String((req.body && req.body.subject) || f['Draft subject'] || '').trim();
    const body = String((req.body && req.body.body) || f['Draft email'] || '').trim();
    if (!subject || !body) return res.status(400).json({ error: 'The subject and email can\'t be empty.' });
    const messageId = await orSendMail({ id, to: f['Email'], subject, text: body });
    const today = orToday();
    res.json(await orSaveAfterSend(id, {
      'Draft subject': subject, 'Draft email': body, 'Status': 'Sent', 'Sent date': today,
      'Follow-up due': orAddDays(today, OR_FOLLOWUP_DAYS), 'Message ID': messageId
    }, 'first email sent'));
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { orSending.delete(id); }
});
const OR_UNSUB_PAGE = (title, body) => PIN_PAGE(title, body + '<p style="margin-top:28px">Patti<br>Eternal Blooms by Patti</p>');
function orUnsubCheck(req) {
  const id = String(req.query.c || ''), t = String(req.query.t || '');
  return /^rec[A-Za-z0-9]{14}$/.test(id) && sameSecret(t, orUnsubToken(id)) ? id : null;
}
// GET /outreach/unsubscribe?c=<contact>&t=<signature> — confirm page.
app.get('/outreach/unsubscribe', async (req, res) => {
  const id = orUnsubCheck(req);
  if (!id) return res.status(400).send(OR_UNSUB_PAGE('This link doesn\'t look right', '<p>Please reply to my email with "unsubscribe" and I\'ll take you off my list.</p>'));
  const rec = (await orRecords().catch(() => [])).find(r => r.id === id);
  if (rec && rec.fields['Opted out']) return res.send(OR_UNSUB_PAGE('You\'re unsubscribed', '<p>You won\'t get any more emails from me.</p>'));
  res.send(OR_UNSUB_PAGE('Unsubscribe?', `<p>Tap below and you won't get any more emails from me.</p><form method="post"><button type="submit" style="font:inherit;font-size:16px;padding:12px 26px;border-radius:8px;border:0;background:#bb8588;color:#fff;cursor:pointer">Unsubscribe</button></form>`));
});
// POST — the button above, or Gmail's one-click unsubscribe (List-Unsubscribe-Post).
app.post('/outreach/unsubscribe', express.urlencoded({ extended: false }), async (req, res) => {
  const id = orUnsubCheck(req);
  if (!id) return res.status(400).send(OR_UNSUB_PAGE('This link doesn\'t look right', '<p>Please reply to my email with "unsubscribe" and I\'ll take you off my list.</p>'));
  const oneClick = (req.body && req.body['List-Unsubscribe']) === 'One-Click';
  try { await orOptOut(id, oneClick ? 'Gmail unsubscribe button' : 'email link'); }
  catch (e) { console.warn('outreach: unsubscribe failed —', e.message); return res.status(500).send(OR_UNSUB_PAGE('Something went wrong', '<p>Please try again in a minute, or reply to my email with "unsubscribe".</p>')); }
  res.send(OR_UNSUB_PAGE('You\'re unsubscribed', '<p>You won\'t get any more emails from me. Sorry for the bother.</p>'));
});
// POST /outreach/check — read the inbox and send due follow-ups now.
app.post('/outreach/check', async (req, res) => {
  if (!orGmailReady()) return res.status(400).json({ error: 'Gmail isn\'t connected yet (GMAIL_APP_PASSWORD).' });
  try { await orSweep(); res.json(await orView()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
setInterval(() => { orSweep(); }, OR_SWEEP_EVERY_MS);

// A background job that fails without a .catch would otherwise stop the whole server (Node 15+),
// taking every screen and webhook down with it. Logged instead, so the cause shows in Render.
process.on('unhandledRejection', e => console.error('Unhandled background error —', e && e.stack || e));

app.listen(PORT, () => {
  console.log(`EB server running on port ${PORT}`);
  ensureOrderWebhook();
  ensureProductWebhook();
  pinLoadAuth().catch(e => console.warn('Pinterest: could not load the saved connection —', e.message));
  metaLoadAuth().catch(e => console.warn('Meta: could not load the saved connection —', e.message));
  if (AIRTABLE_TOKEN) mktRecords().catch(e => console.warn('marketing: could not load the queue —', e.message));
  cutStateLoad();
  setTimeout(() => { orSweep(); }, 2 * 60 * 1000); // replies that came in while the server was restarting
  setTimeout(() => { orFindEmails(); }, 4 * 60 * 1000);
});
