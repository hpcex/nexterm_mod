//! `{{$name}}` dynamic variables, the names Bruno supports (`bruno-common/src/utils/faker-functions.ts`).
//! Bruno uses faker; these produce values of the same shape from small built-in word lists.

use rand::seq::IndexedRandom;
use rand::Rng;

const FIRST: &[&str] = &["James", "Mary", "John", "Patricia", "Robert", "Jennifer", "Michael", "Linda", "William", "Elizabeth", "David", "Barbara", "Richard", "Susan", "Joseph", "Jessica", "Thomas", "Sarah", "Charles", "Karen", "Emma", "Olivia", "Noah", "Liam", "Ava", "Sophia"];
const LAST: &[&str] = &["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez", "Hernandez", "Lopez", "Gonzalez", "Wilson", "Anderson", "Thomas", "Taylor", "Moore", "Jackson", "Martin", "Lee", "Walker"];
const PREFIX: &[&str] = &["Mr.", "Mrs.", "Ms.", "Miss", "Dr."];
const SUFFIX: &[&str] = &["Jr.", "Sr.", "I", "II", "III", "IV", "V", "MD", "DDS", "PhD", "DVM"];
const JOB_AREA: &[&str] = &["Solutions", "Program", "Brand", "Security", "Research", "Marketing", "Directives", "Implementation", "Integration", "Functionality", "Response", "Paradigm", "Tactics", "Identity", "Markets", "Group", "Division", "Applications", "Optimization", "Operations", "Infrastructure", "Intranet", "Communications", "Web", "Branding", "Quality", "Assurance", "Mobility", "Accounts", "Data", "Creative", "Configuration", "Accountability", "Interactions", "Factors", "Usability", "Metrics"];
const JOB_DESCRIPTOR: &[&str] = &["Lead", "Senior", "Direct", "Corporate", "Dynamic", "Future", "Product", "National", "Regional", "District", "Central", "Global", "Customer", "Investor", "International", "Legacy", "Forward", "Internal", "Human", "Chief", "Principal"];
const JOB_TYPE: &[&str] = &["Supervisor", "Associate", "Executive", "Liaison", "Officer", "Manager", "Engineer", "Specialist", "Director", "Coordinator", "Administrator", "Architect", "Analyst", "Designer", "Planner", "Orchestrator", "Technician", "Developer", "Producer", "Consultant", "Assistant", "Facilitator", "Agent", "Representative", "Strategist"];
const CITY: &[&str] = &["Springfield", "Riverside", "Franklin", "Greenville", "Bristol", "Clinton", "Fairview", "Salem", "Madison", "Georgetown", "Arlington", "Ashland", "Dover", "Oxford", "Jackson", "Burlington", "Manchester", "Milton", "Newport", "Auburn"];
const STREET: &[&str] = &["Main", "Oak", "Pine", "Maple", "Cedar", "Elm", "Washington", "Lake", "Hill", "Park", "View", "Sunset", "Railroad", "Church", "Willow", "Mill", "North", "Spring"];
const STREET_SUFFIX: &[&str] = &["Street", "Avenue", "Road", "Lane", "Drive", "Court", "Place", "Way", "Boulevard", "Terrace"];
const COUNTRY: &[&[&str; 2]] = &[&["United States", "US"], &["China", "CN"], &["Japan", "JP"], &["Germany", "DE"], &["France", "FR"], &["United Kingdom", "GB"], &["Canada", "CA"], &["Brazil", "BR"], &["India", "IN"], &["Australia", "AU"], &["Italy", "IT"], &["Spain", "ES"], &["Mexico", "MX"], &["South Korea", "KR"], &["Netherlands", "NL"], &["Sweden", "SE"]];
const COLOR: &[&str] = &["red", "orange", "yellow", "green", "blue", "indigo", "violet", "purple", "pink", "black", "white", "gray", "brown", "cyan", "magenta", "lime", "teal", "olive", "maroon", "navy", "silver", "gold", "salmon", "orchid", "plum", "tan", "turquoise"];
const ABBREVIATION: &[&str] = &["ADP", "AGP", "AI", "API", "ASCII", "CLI", "COM", "CSS", "DNS", "EXE", "FTP", "GB", "HDD", "HEX", "HTTP", "IB", "IP", "JBOD", "JSON", "OCR", "PCI", "PNG", "RAM", "RSS", "SAS", "SCSI", "SDD", "SMS", "SMTP", "SQL", "SSD", "SSL", "TCP", "THX", "TLS", "UDP", "USB", "UTF8", "VGA", "XML", "XSS"];
const PROTOCOL: &[&str] = &["http", "https"];
const DOMAIN_SUFFIX: &[&str] = &["com", "net", "org", "info", "biz", "name", "io", "dev"];
const WORDS: &[&str] = &["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey", "xray", "yankee", "zulu", "matrix", "bandwidth", "pixel", "protocol", "array", "circuit", "monitor", "system", "panel", "feed", "port", "card", "driver", "sensor", "program", "application", "interface", "capacitor", "transmitter", "alarm", "firewall", "hard drive", "microchip"];
const NOUN: &[&str] = &["driver", "protocol", "bandwidth", "panel", "microchip", "program", "port", "card", "array", "interface", "system", "sensor", "firewall", "hard drive", "pixel", "alarm", "feed", "monitor", "application", "transmitter", "bus", "circuit", "capacitor", "matrix"];
const VERB: &[&str] = &["back up", "bypass", "hack", "override", "compress", "copy", "navigate", "index", "connect", "generate", "quantify", "calculate", "synthesize", "input", "transmit", "program", "reboot", "parse"];
const ING_VERB: &[&str] = &["backing up", "bypassing", "hacking", "overriding", "compressing", "copying", "navigating", "indexing", "connecting", "generating", "quantifying", "calculating", "synthesizing", "transmitting", "programming", "parsing"];
const ADJECTIVE: &[&str] = &["auxiliary", "primary", "back-end", "digital", "open-source", "virtual", "cross-platform", "redundant", "online", "haptic", "multi-byte", "bluetooth", "wireless", "1080p", "neural", "optical", "solid state", "mobile"];
const LOREM: &[&str] = &["lorem", "ipsum", "dolor", "sit", "amet", "consectetur", "adipiscing", "elit", "sed", "do", "eiusmod", "tempor", "incididunt", "ut", "labore", "et", "dolore", "magna", "aliqua", "enim", "ad", "minim", "veniam", "quis", "nostrud", "exercitation", "ullamco", "laboris", "nisi", "aliquip", "ex", "ea", "commodo", "consequat", "duis", "aute", "irure", "in", "reprehenderit", "voluptate", "velit", "esse", "cillum", "fugiat", "nulla", "pariatur"];
const COMPANY_SUFFIX: &[&str] = &["Inc", "and Sons", "LLC", "Group"];
const BS_ADJ: &[&str] = &["clicks-and-mortar", "value-added", "vertical", "proactive", "robust", "revolutionary", "scalable", "leading-edge", "innovative", "intuitive", "strategic", "e-business", "mission-critical", "sticky", "one-to-one", "24/7", "end-to-end", "global", "B2B", "B2C", "granular", "frictionless", "virtual", "viral", "dynamic", "best-of-breed", "killer", "magnetic", "bleeding-edge", "web-enabled", "interactive"];
const BS_BUZZ: &[&str] = &["synergize", "strategize", "empower", "leverage", "deliver", "transform", "enable", "integrate", "orchestrate", "monetize", "utilize", "reinvent", "aggregate", "architect", "enhance", "incentivize", "morph", "embrace", "envisioneer", "unleash", "iterate"];
const BS_NOUN: &[&str] = &["synergies", "paradigms", "markets", "partnerships", "infrastructures", "platforms", "initiatives", "channels", "eyeballs", "communities", "ROI", "solutions", "action-items", "portals", "niches", "technologies", "content", "supply-chains", "convergence", "relationships", "architectures", "interfaces", "e-markets", "e-commerce", "systems", "bandwidth", "models", "mindshare", "deliverables", "users", "schemas", "networks", "applications", "metrics", "functionalities", "experiences", "web services", "methodologies"];
const CP_ADJ: &[&str] = &["Adaptive", "Advanced", "Ameliorated", "Assimilated", "Automated", "Balanced", "Business-focused", "Centralized", "Cloned", "Compatible", "Configurable", "Cross-platform", "Customer-focused", "Customizable", "Decentralized", "De-engineered", "Devolved", "Digitized", "Distributed", "Diverse", "Enhanced", "Ergonomic", "Exclusive", "Expanded", "Extended", "Face to face", "Focused", "Front-line", "Fully-configurable", "Grass-roots", "Horizontal", "Implemented", "Innovative", "Integrated", "Intuitive", "Inverse", "Managed", "Mandatory", "Monitored", "Multi-channelled", "Multi-lateral", "Networked", "Object-based", "Open-architected", "Open-source", "Operative", "Optimized", "Optional", "Organic", "Organized", "Persevering", "Persistent", "Polarised", "Pre-emptive", "Proactive", "Profit-focused", "Profound", "Programmable", "Progressive", "Public-key", "Quality-focused", "Reactive", "Realigned", "Re-contextualized", "Re-engineered", "Reduced", "Reverse-engineered", "Right-sized", "Robust", "Seamless", "Secured", "Self-enabling", "Sharable", "Stand-alone", "Streamlined", "Switchable", "Synchronised", "Synergistic", "Synergized", "Team-oriented", "Total", "Triple-buffered", "Universal", "Up-sized", "Upgradable", "User-centric", "User-friendly", "Versatile", "Virtual", "Visionary", "Vision-oriented"];
const CP_DESC: &[&str] = &["24 hour", "24/7", "3rd generation", "4th generation", "5th generation", "6th generation", "actuating", "analyzing", "asymmetric", "asynchronous", "attitude-oriented", "background", "bandwidth-monitored", "bi-directional", "bifurcated", "bottom-line", "clear-thinking", "client-driven", "client-server", "coherent", "cohesive", "composite", "context-sensitive", "contextually-based", "content-based", "dedicated", "demand-driven", "didactic", "directional", "discrete", "disintermediate", "dynamic", "eco-centric", "empowering", "encompassing", "even-keeled", "executive", "explicit", "exuding", "fault-tolerant", "foreground", "fresh-thinking", "full-range", "global", "grid-enabled", "heuristic", "high-level", "holistic", "homogeneous", "human-resource", "hybrid", "impactful", "incremental", "intangible", "interactive", "intermediate", "leading edge", "local", "logistical", "maximized", "methodical", "mission-critical", "mobile", "modular", "motivating", "multimedia", "multi-state", "multi-tasking", "national", "needs-based", "neutral", "next generation", "non-volatile", "object-oriented", "optimal", "optimizing", "radical", "real-time", "reciprocal", "regional", "responsive", "scalable", "secondary", "solution-oriented", "stable", "static", "systematic", "systemic", "system-worthy", "tangible", "tertiary", "transitional", "uniform", "upward-trending", "user-facing", "value-added", "web-enabled", "well-modulated", "zero administration", "zero defect", "zero tolerance"];
const CP_NOUN: &[&str] = &["ability", "access", "adapter", "algorithm", "alliance", "analyzer", "application", "approach", "architecture", "archive", "artificial intelligence", "array", "attitude", "benchmark", "budgetary management", "capability", "capacity", "challenge", "circuit", "collaboration", "complexity", "concept", "conglomeration", "contingency", "core", "customer loyalty", "database", "data-warehouse", "definition", "emulation", "encoding", "encryption", "extranet", "firmware", "flexibility", "focus group", "forecast", "frame", "framework", "function", "functionalities", "Graphic Interface", "groupware", "Graphical User Interface", "hardware", "help-desk", "hierarchy", "hub", "implementation", "info-mediaries", "infrastructure", "initiative", "installation", "instruction set", "interface", "internet solution", "intranet", "knowledge user", "knowledge base", "local area network", "leverage", "matrices", "matrix", "methodology", "middleware", "migration", "model", "moderator", "monitoring", "moratorium", "neural-net", "open architecture", "open system", "orchestration", "paradigm", "parallelism", "policy", "portal", "pricing structure", "process improvement", "product", "productivity", "project", "projection", "protocol", "secured line", "service-desk", "software", "solution", "standardization", "strategy", "structure", "success", "superstructure", "support", "synergy", "system engine", "task-force", "throughput", "time-frame", "toolset", "utilisation", "website", "workforce"];
const DB_COLUMN: &[&str] = &["id", "title", "name", "email", "phone", "token", "group", "category", "password", "comment", "avatar", "status", "createdAt", "updatedAt"];
const DB_TYPE: &[&str] = &["int", "varchar", "text", "date", "datetime", "tinyint", "time", "timestamp", "smallint", "mediumint", "bigint", "decimal", "float", "double", "real", "bit", "boolean", "serial", "blob", "binary", "enum", "set", "geometry", "point"];
const DB_COLLATION: &[&str] = &["utf8_unicode_ci", "utf8_general_ci", "utf8_bin", "ascii_bin", "ascii_general_ci", "cp1250_bin", "cp1250_general_ci"];
const DB_ENGINE: &[&str] = &["InnoDB", "MyISAM", "MEMORY", "CSV", "BLACKHOLE", "ARCHIVE"];
const WEEKDAY: &[&str] = &["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTH: &[&str] = &["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const FILE_EXT: &[(&str, &str, &str)] = &[("pdf", "application", "application/pdf"), ("json", "application", "application/json"), ("png", "image", "image/png"), ("jpeg", "image", "image/jpeg"), ("gif", "image", "image/gif"), ("mp4", "video", "video/mp4"), ("mp3", "audio", "audio/mpeg"), ("wav", "audio", "audio/wav"), ("txt", "text", "text/plain"), ("html", "text", "text/html"), ("csv", "text", "text/csv"), ("zip", "application", "application/zip"), ("xml", "application", "application/xml")];
const DEPARTMENT: &[&str] = &["Books", "Movies", "Music", "Games", "Electronics", "Computers", "Home", "Garden", "Tools", "Grocery", "Health", "Beauty", "Toys", "Kids", "Baby", "Clothing", "Shoes", "Jewelery", "Sports", "Outdoors", "Automotive", "Industrial"];
const PRODUCT_ADJ: &[&str] = &["Small", "Ergonomic", "Electronic", "Rustic", "Intelligent", "Gorgeous", "Incredible", "Elegant", "Fantastic", "Practical", "Modern", "Recycled", "Sleek", "Bespoke", "Awesome", "Generic", "Handcrafted", "Handmade", "Oriental", "Licensed", "Luxurious", "Refined", "Unbranded", "Tasty"];
const PRODUCT_MATERIAL: &[&str] = &["Steel", "Bronze", "Wooden", "Concrete", "Plastic", "Cotton", "Granite", "Rubber", "Metal", "Soft", "Fresh", "Frozen"];
const PRODUCT: &[&str] = &["Chair", "Car", "Computer", "Keyboard", "Mouse", "Bike", "Ball", "Gloves", "Pants", "Shirt", "Table", "Shoes", "Hat", "Towels", "Soap", "Tuna", "Chicken", "Fish", "Cheese", "Bacon", "Pizza", "Salad", "Sausages", "Chips"];
const TRANSACTION: &[&str] = &["deposit", "withdrawal", "payment", "invoice"];
const CURRENCY: &[(&str, &str, &str)] = &[("USD", "US Dollar", "$"), ("EUR", "Euro", "€"), ("GBP", "Pound Sterling", "£"), ("JPY", "Yen", "¥"), ("CNY", "Yuan Renminbi", "¥"), ("INR", "Indian Rupee", "₹"), ("KRW", "Won", "₩"), ("BRL", "Brazilian Real", "R$"), ("CAD", "Canadian Dollar", "$"), ("AUD", "Australian Dollar", "$")];
const ACCOUNT_NAME: &[&str] = &["Checking Account", "Savings Account", "Money Market Account", "Investment Account", "Home Loan Account", "Credit Card Account", "Auto Loan Account", "Personal Loan Account"];
const LOCALES: &[&str] = &["en", "zh_CN", "de", "fr", "ja", "ko", "es", "it", "pt_BR", "ru", "nl", "sv", "pl", "tr"];
const USER_AGENTS: &[&str] = &[
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15",
    "Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1",
];
const IMAGE_TOPICS: &[(&str, &str)] = &[
    ("randomAbstractImage", "abstract"),
    ("randomAnimalsImage", "animals"),
    ("randomBusinessImage", "business"),
    ("randomCatsImage", "cats"),
    ("randomCityImage", "city"),
    ("randomFoodImage", "food"),
    ("randomNightlifeImage", "nightlife"),
    ("randomFashionImage", "fashion"),
    ("randomPeopleImage", "people"),
    ("randomNatureImage", "nature"),
    ("randomSportsImage", "sports"),
    ("randomTransportImage", "transport"),
];

/// All supported names (for completion in the editor).
pub const NAMES: &[&str] = &[
    "guid", "timestamp", "isoTimestamp", "randomUUID", "randomNanoId", "randomAlphaNumeric", "randomBoolean", "randomInt", "randomColor", "randomHexColor", "randomAbbreviation", "randomIP", "randomIPV4", "randomIPV6", "randomMACAddress", "randomPassword", "randomLocale", "randomUserAgent", "randomProtocol", "randomSemver", "randomFirstName", "randomLastName", "randomFullName", "randomNamePrefix", "randomNameSuffix", "randomJobArea", "randomJobDescriptor", "randomJobTitle", "randomJobType", "randomPhoneNumber", "randomPhoneNumberExt", "randomCity", "randomStreetName", "randomStreetAddress", "randomCountry", "randomCountryCode", "randomLatitude", "randomLongitude", "randomAvatarImage", "randomImageUrl", "randomAbstractImage", "randomAnimalsImage", "randomBusinessImage", "randomCatsImage", "randomCityImage", "randomFoodImage", "randomNightlifeImage", "randomFashionImage", "randomPeopleImage", "randomNatureImage", "randomSportsImage", "randomTransportImage", "randomImageDataUri", "randomBankAccount", "randomBankAccountName", "randomCreditCardMask", "randomBankAccountBic", "randomBankAccountIban", "randomTransactionType", "randomCurrencyCode", "randomCurrencyName", "randomCurrencySymbol", "randomBitcoin", "randomCompanyName", "randomCompanySuffix", "randomBs", "randomBsAdjective", "randomBsBuzz", "randomBsNoun", "randomCatchPhrase", "randomCatchPhraseAdjective", "randomCatchPhraseDescriptor", "randomCatchPhraseNoun", "randomDatabaseColumn", "randomDatabaseType", "randomDatabaseCollation", "randomDatabaseEngine", "randomDateFuture", "randomDatePast", "randomDateRecent", "randomWeekday", "randomMonth", "randomDomainName", "randomDomainSuffix", "randomDomainWord", "randomEmail", "randomExampleEmail", "randomUserName", "randomUrl", "randomFileName", "randomFileType", "randomFileExt", "randomCommonFileName", "randomCommonFileType", "randomCommonFileExt", "randomFilePath", "randomDirectoryPath", "randomMimeType", "randomPrice", "randomProduct", "randomProductAdjective", "randomProductMaterial", "randomProductName", "randomDepartment", "randomNoun", "randomVerb", "randomIngverb", "randomAdjective", "randomWord", "randomWords", "randomPhrase", "randomLoremWord", "randomLoremWords", "randomLoremSentence", "randomLoremSentences", "randomLoremParagraph", "randomLoremParagraphs", "randomLoremText", "randomLoremSlug", "randomLoremLines",
];

fn pick<'a>(r: &mut impl Rng, list: &[&'a str]) -> &'a str {
    list.choose(r).copied().unwrap_or("")
}

fn digits(r: &mut impl Rng, n: usize) -> String {
    (0..n).map(|_| char::from(b'0' + r.random_range(0..10u8))).collect()
}

fn alnum(r: &mut impl Rng, n: usize, alphabet: &[u8]) -> String {
    (0..n).map(|_| alphabet[r.random_range(0..alphabet.len())] as char).collect()
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

fn lorem_words(r: &mut impl Rng, n: usize) -> String {
    (0..n).map(|_| pick(r, LOREM)).collect::<Vec<_>>().join(" ")
}

fn lorem_sentence(r: &mut impl Rng) -> String {
    let n = r.random_range(4..10);
    format!("{}.", capitalize(&lorem_words(r, n)))
}

fn lorem_paragraph(r: &mut impl Rng) -> String {
    (0..3).map(|_| lorem_sentence(r)).collect::<Vec<_>>().join(" ")
}

fn date_offset(r: &mut impl Rng, from_days: i64, to_days: i64) -> String {
    let secs = r.random_range(from_days * 86400..to_days * 86400);
    let t = chrono::Utc::now() + chrono::Duration::seconds(secs);
    // JavaScript Date#toString-like, as faker's Date stringifies.
    t.format("%a %b %d %Y %H:%M:%S GMT+0000 (Coordinated Universal Time)").to_string()
}

/// The value of `{{$name}}`, `None` for unknown names (left as typed).
pub fn generate(name: &str) -> Option<String> {
    let r = &mut rand::rng();
    const ALNUM: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const NANO: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    const LOWER_ALNUM: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let first = || pick(&mut rand::rng(), FIRST).to_string();
    let last = || pick(&mut rand::rng(), LAST).to_string();
    if let Some((_, topic)) = IMAGE_TOPICS.iter().find(|(n, _)| *n == name) {
        return Some(format!("https://loremflickr.com/640/480/{topic}?lock={}", r.random_range(0..100000)));
    }
    let v = match name {
        "guid" | "randomUUID" => uuid::Uuid::new_v4().to_string(),
        "timestamp" => chrono::Utc::now().timestamp().to_string(),
        "isoTimestamp" => chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        "randomNanoId" => alnum(r, 21, NANO),
        "randomAlphaNumeric" => alnum(r, 1, LOWER_ALNUM),
        "randomBoolean" => r.random_bool(0.5).to_string(),
        "randomInt" => r.random_range(0..=1000).to_string(),
        "randomColor" => pick(r, COLOR).into(),
        "randomHexColor" => format!("#{:06x}", r.random_range(0..0x1000000u32)),
        "randomAbbreviation" => pick(r, ABBREVIATION).into(),
        "randomIP" | "randomIPV4" => format!("{}.{}.{}.{}", r.random_range(0..256), r.random_range(0..256), r.random_range(0..256), r.random_range(0..256)),
        "randomIPV6" => (0..8).map(|_| format!("{:x}", r.random_range(0..0x10000u32))).collect::<Vec<_>>().join(":"),
        "randomMACAddress" => (0..6).map(|_| format!("{:02x}", r.random_range(0..256u32))).collect::<Vec<_>>().join(":"),
        "randomPassword" => alnum(r, 15, ALNUM),
        "randomLocale" => pick(r, LOCALES).into(),
        "randomUserAgent" => pick(r, USER_AGENTS).into(),
        "randomProtocol" => pick(r, PROTOCOL).into(),
        "randomSemver" => format!("{}.{}.{}", r.random_range(0..10), r.random_range(0..10), r.random_range(0..10)),
        "randomFirstName" => first(),
        "randomLastName" => last(),
        "randomFullName" => format!("{} {}", first(), last()),
        "randomNamePrefix" => pick(r, PREFIX).into(),
        "randomNameSuffix" => pick(r, SUFFIX).into(),
        "randomJobArea" => pick(r, JOB_AREA).into(),
        "randomJobDescriptor" => pick(r, JOB_DESCRIPTOR).into(),
        "randomJobTitle" => format!("{} {} {}", pick(r, JOB_DESCRIPTOR), pick(r, JOB_AREA), pick(r, JOB_TYPE)),
        "randomJobType" => pick(r, JOB_TYPE).into(),
        "randomPhoneNumber" => format!("{}-{}-{}", digits(r, 3), digits(r, 3), digits(r, 4)),
        "randomPhoneNumberExt" => format!("{}-{}-{}-{}", digits(r, 2), digits(r, 3), digits(r, 3), digits(r, 4)),
        "randomCity" => pick(r, CITY).into(),
        "randomStreetName" => format!("{} {}", pick(r, STREET), pick(r, STREET_SUFFIX)),
        "randomStreetAddress" => format!("{} {} {}", r.random_range(1..10000), pick(r, STREET), pick(r, STREET_SUFFIX)),
        "randomCountry" => COUNTRY.choose(r).map(|c| c[0]).unwrap_or("").into(),
        "randomCountryCode" => COUNTRY.choose(r).map(|c| c[1]).unwrap_or("").into(),
        "randomLatitude" => format!("{:.4}", r.random_range(-90.0..90.0f64)),
        "randomLongitude" => format!("{:.4}", r.random_range(-180.0..180.0f64)),
        "randomAvatarImage" => format!("https://avatars.githubusercontent.com/u/{}", r.random_range(1..100000000)),
        "randomImageUrl" => format!("https://loremflickr.com/640/480?lock={}", r.random_range(0..100000)),
        "randomImageDataUri" => "data:image/svg+xml;charset=UTF-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22640%22%20height%3D%22480%22%3E%3Crect%20width%3D%22100%25%22%20height%3D%22100%25%22%20fill%3D%22grey%22%2F%3E%3C%2Fsvg%3E".into(),
        "randomBankAccount" => digits(r, 8),
        "randomBankAccountName" => pick(r, ACCOUNT_NAME).into(),
        "randomCreditCardMask" => digits(r, 4),
        "randomBankAccountBic" => format!("{}{}{}", alnum(r, 4, b"ABCDEFGHIJKLMNOPQRSTUVWXYZ"), pick(r, &["US", "DE", "GB", "FR", "CN"]), alnum(r, 2, b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")),
        "randomBankAccountIban" => format!("DE{}{}", digits(r, 2), digits(r, 18)),
        "randomTransactionType" => pick(r, TRANSACTION).into(),
        "randomCurrencyCode" => CURRENCY.choose(r).map(|c| c.0).unwrap_or("").into(),
        "randomCurrencyName" => CURRENCY.choose(r).map(|c| c.1).unwrap_or("").into(),
        "randomCurrencySymbol" => CURRENCY.choose(r).map(|c| c.2).unwrap_or("").into(),
        "randomBitcoin" => format!("1{}", alnum(r, 33, b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz")),
        "randomCompanyName" => format!("{} {}", last(), pick(r, COMPANY_SUFFIX)),
        "randomCompanySuffix" => pick(r, COMPANY_SUFFIX).into(),
        "randomBs" => format!("{} {} {}", pick(r, BS_BUZZ), pick(r, BS_ADJ), pick(r, BS_NOUN)),
        "randomBsAdjective" => pick(r, BS_ADJ).into(),
        "randomBsBuzz" => pick(r, BS_BUZZ).into(),
        "randomBsNoun" => pick(r, BS_NOUN).into(),
        "randomCatchPhrase" => format!("{} {} {}", pick(r, CP_ADJ), pick(r, CP_DESC), pick(r, CP_NOUN)),
        "randomCatchPhraseAdjective" => pick(r, CP_ADJ).into(),
        "randomCatchPhraseDescriptor" => pick(r, CP_DESC).into(),
        "randomCatchPhraseNoun" => pick(r, CP_NOUN).into(),
        "randomDatabaseColumn" => pick(r, DB_COLUMN).into(),
        "randomDatabaseType" => pick(r, DB_TYPE).into(),
        "randomDatabaseCollation" => pick(r, DB_COLLATION).into(),
        "randomDatabaseEngine" => pick(r, DB_ENGINE).into(),
        "randomDateFuture" => date_offset(r, 1, 365),
        "randomDatePast" => date_offset(r, -365, -1),
        "randomDateRecent" => date_offset(r, -1, 0),
        "randomWeekday" => pick(r, WEEKDAY).into(),
        "randomMonth" => pick(r, MONTH).into(),
        "randomDomainName" => format!("{}.{}", pick(r, WORDS).replace(' ', "-"), pick(r, DOMAIN_SUFFIX)),
        "randomDomainSuffix" => pick(r, DOMAIN_SUFFIX).into(),
        "randomDomainWord" => pick(r, WORDS).replace(' ', "-"),
        "randomEmail" => format!("{}.{}@{}.{}", first(), last(), pick(r, &["gmail", "yahoo", "hotmail", "outlook"]), "com"),
        "randomExampleEmail" => format!("{}.{}@example.{}", first(), last(), pick(r, &["com", "net", "org"])),
        "randomUserName" => format!("{}.{}{}", first(), last(), r.random_range(0..100)),
        "randomUrl" => format!("https://{}.{}", pick(r, WORDS).replace(' ', "-"), pick(r, DOMAIN_SUFFIX)),
        "randomFileName" | "randomCommonFileName" => {
            let (ext, _, _) = FILE_EXT.choose(r).copied().unwrap_or(("txt", "text", "text/plain"));
            format!("{}_{}.{ext}", pick(r, LOREM), pick(r, LOREM))
        }
        "randomFileType" | "randomCommonFileType" => FILE_EXT.choose(r).map(|f| f.1).unwrap_or("text").into(),
        "randomFileExt" | "randomCommonFileExt" => FILE_EXT.choose(r).map(|f| f.0).unwrap_or("txt").into(),
        "randomFilePath" => format!("/{}/{}.{}", pick(r, &["usr", "var", "home", "opt", "etc"]), pick(r, LOREM), FILE_EXT.choose(r).map(|f| f.0).unwrap_or("txt")),
        "randomDirectoryPath" => format!("/{}/{}", pick(r, &["usr", "var", "home", "opt", "etc"]), pick(r, LOREM)),
        "randomMimeType" => FILE_EXT.choose(r).map(|f| f.2).unwrap_or("text/plain").into(),
        "randomPrice" => format!("{}.{}", r.random_range(1..1000), digits(r, 2)),
        "randomProduct" => pick(r, PRODUCT).into(),
        "randomProductAdjective" => pick(r, PRODUCT_ADJ).into(),
        "randomProductMaterial" => pick(r, PRODUCT_MATERIAL).into(),
        "randomProductName" => format!("{} {} {}", pick(r, PRODUCT_ADJ), pick(r, PRODUCT_MATERIAL), pick(r, PRODUCT)),
        "randomDepartment" => pick(r, DEPARTMENT).into(),
        "randomNoun" => pick(r, NOUN).into(),
        "randomVerb" => pick(r, VERB).into(),
        "randomIngverb" => pick(r, ING_VERB).into(),
        "randomAdjective" => pick(r, ADJECTIVE).into(),
        "randomWord" => pick(r, WORDS).into(),
        "randomWords" => (0..r.random_range(2..5)).map(|_| pick(&mut rand::rng(), WORDS)).collect::<Vec<_>>().join(" "),
        "randomPhrase" => format!("{} the {} {}!", capitalize(pick(r, VERB)), pick(r, ADJECTIVE), pick(r, NOUN)),
        "randomLoremWord" => pick(r, LOREM).into(),
        "randomLoremWords" => lorem_words(r, 3),
        "randomLoremSentence" => lorem_sentence(r),
        "randomLoremSentences" => (0..r.random_range(2..6)).map(|_| lorem_sentence(&mut rand::rng())).collect::<Vec<_>>().join(" "),
        "randomLoremParagraph" => lorem_paragraph(r),
        "randomLoremParagraphs" => (0..3).map(|_| lorem_paragraph(&mut rand::rng())).collect::<Vec<_>>().join("\n \r"),
        "randomLoremText" => lorem_paragraph(r),
        "randomLoremSlug" => lorem_words(r, 3).replace(' ', "-"),
        "randomLoremLines" => (0..r.random_range(1..5)).map(|_| lorem_sentence(&mut rand::rng())).collect::<Vec<_>>().join("\n"),
        _ => return None,
    };
    Some(v)
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_name_generates() {
        for n in super::NAMES {
            assert!(super::generate(n).is_some_and(|v| !v.is_empty()), "{n}");
        }
        assert!(super::generate("nope").is_none());
        assert_eq!(super::generate("randomUUID").unwrap().len(), 36);
    }
}
