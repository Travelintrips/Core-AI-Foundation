/**
 * Project Wizard — /start
 *
 * AI-guided creative project intake. Replaces the old service-marketplace
 * browse flow. Collects project context in 5 steps, shows an AI workflow
 * plan, lets the customer pick a package, then creates a service request
 * using the existing catalog API.
 */

import { useState, useEffect, useRef } from "react";
import { useLocation, useSearch } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowRight, ArrowLeft, Sparkles, CheckCircle2, Upload,
  X, Loader2, ChevronRight, Diamond, Play, Zap, Clock, Star,
  Users, Package, Building2, FileText, Image, Megaphone, Globe,
  Cpu, LayoutGrid, Palette, Camera, Presentation,
} from "lucide-react";
import { usePublicCatalog, type CatalogService } from "@/hooks/use-catalog";
import { useTranslation, type Lang } from "@/lib/i18n";
import { SEOMeta } from "@/components/SEOMeta";

/* ─────────────────────────────────────────────────────────
   CONSTANTS
───────────────────────────────────────────────────────── */

export const PROJECT_CATEGORIES = [
  { id: "branding",          emoji: "🎨", label: "Branding & Logo",       labelId: "Branding & Logo",       icon: Palette,       color: "#7C6EFA", keywords: ["brand", "logo", "identity"] },
  { id: "packaging",         emoji: "📦", label: "Packaging Produk",      labelId: "Packaging Produk",      icon: Package,       color: "#F97316", keywords: ["packaging", "kemasan"] },
  { id: "fashion",           emoji: "👗", label: "Fashion Design",         labelId: "Desain Fashion",        icon: Sparkles,      color: "#EC4899", keywords: ["fashion", "koleksi", "collection"] },
  { id: "interior",          emoji: "🏠", label: "Interior Design",        labelId: "Desain Interior",       icon: LayoutGrid,    color: "#22D3EE", keywords: ["interior", "ruang", "space"] },
  { id: "company_profile",   emoji: "🏢", label: "Company Profile",        labelId: "Profil Perusahaan",     icon: Building2,     color: "#10B981", keywords: ["company", "profile", "profil"] },
  { id: "pitch_deck",        emoji: "📊", label: "Pitch Deck",             labelId: "Pitch Deck",            icon: Presentation,  color: "#F59E0B", keywords: ["pitch", "deck", "presentation", "investor"] },
  { id: "social_media",      emoji: "📱", label: "Social Media Content",   labelId: "Konten Media Sosial",   icon: Camera,        color: "#8B5CF6", keywords: ["social", "media", "content", "konten"] },
  { id: "website",           emoji: "🌐", label: "Website",                labelId: "Website",               icon: Globe,         color: "#06B6D4", keywords: ["web", "website", "landing"] },
  { id: "ai_image",          emoji: "📸", label: "AI Image Campaign",      labelId: "Kampanye AI Visual",    icon: Image,         color: "#F43F5E", keywords: ["image", "visual", "campaign", "foto"] },
  { id: "creative_marketing",emoji: "🎬", label: "Creative Marketing",     labelId: "Pemasaran Kreatif",     icon: Megaphone,     color: "#EAB308", keywords: ["marketing", "campaign", "iklan"] },
];

const CATEGORY_LABELS: Record<Lang, Record<string, string>> = {
  id: {
    branding: "Branding & Logo",
    packaging: "Packaging Produk",
    fashion: "Desain Fashion",
    interior: "Desain Interior",
    company_profile: "Profil Perusahaan",
    pitch_deck: "Pitch Deck",
    social_media: "Konten Media Sosial",
    website: "Website",
    ai_image: "Kampanye AI Visual",
    creative_marketing: "Pemasaran Kreatif",
  },
  en: {
    branding: "Branding & Logo",
    packaging: "Product Packaging",
    fashion: "Fashion Design",
    interior: "Interior Design",
    company_profile: "Company Profile",
    pitch_deck: "Pitch Deck",
    social_media: "Social Media Content",
    website: "Website",
    ai_image: "AI Image Campaign",
    creative_marketing: "Creative Marketing",
  },
};

function categoryLabel(categoryId: string, lang: Lang) {
  return CATEGORY_LABELS[lang][categoryId] ?? CATEGORY_LABELS.en[categoryId] ?? "Creative Project";
}

/* Workflow steps shown per category */
const CATEGORY_WORKFLOWS: Record<string, string[]> = {
  branding:          ["Brand Research", "Logo Design", "Identity System", "Brand Guidelines", "Asset Kit"],
  packaging:         ["Market Research", "Concept Design", "Packaging Mockup", "Print-Ready Files", "Brand Integration"],
  fashion:           ["Brand Strategy", "Collection Brief", "Visual Campaign", "Campaign Copy", "Lookbook"],
  interior:          ["Client Brief", "Concept & Mood Board", "3D Visualization", "Material Spec", "Presentation"],
  company_profile:   ["Business Analysis", "Content Strategy", "Design & Layout", "Photography Direction", "PDF & Print"],
  pitch_deck:        ["Story Framework", "Slide Design", "Data Visualization", "Executive Summary", "Investor Pack"],
  social_media:      ["Content Strategy", "Visual Templates", "Caption Copy", "Posting Calendar", "Analytics Report"],
  website:           ["UX Strategy", "Wireframes", "Visual Design", "Copy & SEO", "Design Handoff"],
  ai_image:          ["Creative Briefing", "AI Generation", "Quality Review", "Text Overlay", "Final Delivery"],
  creative_marketing:["Campaign Strategy", "Creative Concept", "Visual Production", "Copywriting", "Campaign Report"],
};

const CATEGORY_WORKFLOWS_ID: Record<string, string[]> = {
  branding: ["Riset Brand", "Desain Logo", "Sistem Identitas", "Panduan Brand", "Asset Kit"],
  packaging: ["Riset Pasar", "Desain Konsep", "Mockup Kemasan", "File Siap Cetak", "Integrasi Brand"],
  fashion: ["Strategi Brand", "Brief Koleksi", "Kampanye Visual", "Copy Kampanye", "Lookbook"],
  interior: ["Brief Klien", "Konsep & Moodboard", "Visualisasi 3D", "Spesifikasi Material", "Presentasi"],
  company_profile: ["Analisis Bisnis", "Strategi Konten", "Desain & Layout", "Arahan Fotografi", "PDF & Cetak"],
  pitch_deck: ["Kerangka Cerita", "Desain Slide", "Visualisasi Data", "Ringkasan Eksekutif", "Investor Pack"],
  social_media: ["Strategi Konten", "Template Visual", "Copy Caption", "Kalender Posting", "Laporan Analitik"],
  website: ["Strategi UX", "Wireframe", "Desain Visual", "Copy & SEO", "Serah Terima Desain"],
  ai_image: ["Brief Kreatif", "Generasi AI", "Review Kualitas", "Overlay Teks", "Pengiriman Final"],
  creative_marketing: ["Strategi Kampanye", "Konsep Kreatif", "Produksi Visual", "Copywriting", "Laporan Kampanye"],
};

function workflowFor(categoryId: string, lang: Lang) {
  return (lang === "id" ? CATEGORY_WORKFLOWS_ID : CATEGORY_WORKFLOWS)[categoryId]
    ?? (lang === "id" ? CATEGORY_WORKFLOWS_ID.branding : CATEGORY_WORKFLOWS.branding);
}

const PACKAGE_TIERS = [
  {
    id: "starter",
    name: "Starter",
    price: "Hubungi kami",
    badge: null,
    color: "#22D3EE",
    features: [
      "3–5 deliverable",
      "2× revisi",
      "AI model standar",
      "5 hari kerja",
      "PDF final",
    ],
  },
  {
    id: "professional",
    name: "Professional",
    price: "Hubungi kami",
    badge: "Paling Populer",
    color: "#7C6EFA",
    features: [
      "8–12 deliverable",
      "5× revisi",
      "AI model premium",
      "3 hari kerja",
      "Human review",
      "Editable source file",
    ],
  },
  {
    id: "enterprise",
    name: "Enterprise",
    price: "Hubungi kami",
    badge: null,
    color: "#F59E0B",
    features: [
      "Tidak terbatas",
      "Revisi unlimited",
      "Multi-AI workflow",
      "Priority queue",
      "Dedicated manager",
      "Extended usage rights",
    ],
  },
];

const WIZARD_STEPS = [
  { id: 1, label: "Apa yang dibuat" },
  { id: 2, label: "Profil Anda" },
  { id: 3, label: "Konteks" },
  { id: 4, label: "Tujuan" },
  { id: 5, label: "Referensi" },
];

const WIZARD_STEP_LABELS: Record<Lang, string[]> = {
  id: ["Apa yang dibuat", "Profil Anda", "Konteks", "Tujuan", "Referensi"],
  en: ["What to create", "Your profile", "Context", "Goals", "References"],
};

/* Category-adaptive content for steps 1–5 */
const CATEGORY_DESC_PLACEHOLDER: Record<string, string> = {
  interior:          'Contoh: "Saya ingin mendesain ulang ruang makan keluarga, konsep Japandi, sekitar 4x5 meter, untuk 6 orang."',
  branding:          'Contoh: "Saya ingin membuat brand fashion wanita premium untuk target usia 25–35 tahun, nuansa minimalis dan elegan."',
  packaging:         'Contoh: "Produk skincare saya butuh kemasan yang mewah, warna hitam & emas, untuk segmen premium."',
  fashion:           'Contoh: "Ingin membuat koleksi ready-to-wear casual wanita dengan sentuhan batik modern untuk pasar millennial."',
  company_profile:   'Contoh: "Perusahaan logistik 10 tahun, butuh company profile baru untuk pitching investor & klien korporat."',
  pitch_deck:        'Contoh: "Startup fintech tahap seed, butuh pitch deck untuk fundraising Series A, target investor Asia Tenggara."',
  social_media:      'Contoh: "Kafe baru di Jakarta Selatan, butuh konten Instagram yang konsisten — feed, Reels, Stories — selama 3 bulan."',
  website:           'Contoh: "Butuh landing page untuk kursus online desain grafis, target peserta mahasiswa dan fresh graduate."',
  ai_image:          'Contoh: "Butuh 20 foto editorial produk tas kulit premium, background studio, mood elegan dan modern."',
  creative_marketing:'Contoh: "Campaign Ramadan untuk brand makanan, butuh konsep kreatif, visual, dan copy untuk semua platform digital."',
};

const CATEGORY_DESC_PLACEHOLDER_EN: Record<string, string> = {
  interior:          'Example: "I want to redesign our family dining room in a Japandi style, around 4x5 meters, for six people."',
  branding:          'Example: "I want to create a premium womenswear brand for ages 25–35, with a minimalist and elegant feel."',
  packaging:         'Example: "My skincare product needs premium packaging in black and gold for an upscale segment."',
  fashion:           'Example: "I want a casual womenswear ready-to-wear collection with a modern batik touch for millennials."',
  company_profile:   'Example: "A 10-year logistics company needs a new profile for investor and corporate-client pitches."',
  pitch_deck:        'Example: "A seed-stage fintech startup needs a Series A fundraising deck for Southeast Asian investors."',
  social_media:      'Example: "A new café in South Jakarta needs consistent Instagram content—feed, Reels, and Stories—for three months."',
  website:           'Example: "I need a landing page for an online graphic-design course targeting students and recent graduates."',
  ai_image:          'Example: "I need 20 editorial product photos of premium leather bags with a studio background and elegant mood."',
  creative_marketing:'Example: "A Ramadan campaign for a food brand with creative concept, visuals, and copy across digital platforms."',
};

const CATEGORY_STYLE_PLACEHOLDER_EN: Record<string, string> = {
  interior:          "Example: Japandi — natural wood, cream linen, no excessive ornament. Avoid bright colors.",
  branding:          "Example: Black and gold, premium and minimal, avoiding bright colors.",
  packaging:         "Example: Clean and premium, serif typography, earth tones. References: Aesop, Le Labo.",
  fashion:           "Example: Modern-feminine, pastel and nude palette, clean silhouettes. References: COS, Theory.",
  company_profile:   "Example: Professional and modern, navy and gray, A4 portrait layout.",
  pitch_deck:        "Example: Modern minimal, dark mode, yellow highlights. Avoid too much text per slide.",
  social_media:      "Example: Warm and cozy mood, golden filter preset, rounded typography. Reference: @kompas.com.",
  website:           "Example: Clean, generous whitespace, purple accent. References: Stripe.com, Linear.app.",
  ai_image:          "Example: Editorial—soft studio lighting, clean white background, dramatic shadows.",
  creative_marketing:"Example: Bold and playful, high-contrast colors, large headlines. Inspiration: Nike, Tokopedia.",
};

const PACKAGE_FEATURES_EN: Record<string, string[]> = {
  starter: ["3–5 deliverables", "2× revisions", "Standard AI model", "5 business days", "Final PDF"],
  professional: ["8–12 deliverables", "5× revisions", "Premium AI model", "3 business days", "Human review", "Editable source file"],
  enterprise: ["Unlimited", "Unlimited revisions", "Multi-AI workflow", "Priority queue", "Dedicated manager", "Extended usage rights"],
};

const PACKAGE_BADGES: Record<Lang, Record<string, string>> = {
  id: { professional: "Paling Populer" },
  en: { professional: "Most Popular" },
};

function packageDisplay(pkg: typeof PACKAGE_TIERS[number], lang: Lang) {
  return {
    ...pkg,
    price: lang === "en" ? "Contact us" : pkg.price,
    badge: PACKAGE_BADGES[lang][pkg.id] ?? pkg.badge,
    features: lang === "en" ? PACKAGE_FEATURES_EN[pkg.id] ?? pkg.features : pkg.features,
  };
}

const START_COPY: Record<Lang, Record<string, string>> = {
  id: {
    detected: "Terdeteksi",
    changeCategory: "Ganti kategori ↓",
    close: "↑ Tutup",
    projectCategory: "Kategori project",
    projectDescription: "Deskripsi project Anda *",
    whatToCreate: "Apa yang dibuat",
    whatDoYouWant: "Apa yang ingin Anda buat?",
    explainNeed: "Jelaskan kebutuhan Anda. Semakin detail, semakin tepat workflow AI yang kami siapkan.",
    projectProfile: "Profil proyek Anda",
    tellBusiness: "Ceritakan bisnis Anda",
    adaptWorkflow: "AI kami menyesuaikan workflow berdasarkan profil",
    projectScale: " dan skala proyek",
    businessScale: " bisnis Anda.",
    clientType: "Tipe klien / lingkungan",
    industry: "Industri",
    aboutRoom: "Tentang ruangan & pengguna",
    aboutRoomDesc: "Detail ini membantu AI memahami skala dan fungsi ruangan yang akan didesain.",
    targetMarket: "Siapa target market Anda?",
    targetMarketDesc: "Memahami audiens Anda membantu AI membuat konten yang beresonansi.",
    roomUsers: "Siapa pengguna utama ruangan ini?",
    audience: "Deskripsi target audiens *",
    geography: "Jangkauan geografis",
    projectLocation: "Lokasi proyek",
    projectGoal: "Apa tujuan project ini?",
    projectGoalDesc: "Tujuan yang jelas menghasilkan deliverable yang lebih tepat sasaran.",
    mainGoal: "Tujuan utama *",
    completionTarget: "Target waktu selesai",
    referencesStyle: "Referensi & preferensi gaya",
    optionalShare: "Opsional — bagikan referensi visual atau",
    interiorDesigner: "desainer interior",
    brand: "brand",
    referenceLink: "Link referensi (website, Instagram, Behance, dll.)",
    interiorReferenceLink: "Link referensi (Pinterest, Houzz, Instagram, dll.)",
    pasteLinks: "Paste link referensi, satu per baris. Contoh:\nhttps://www.pinterest.com/...\nhttps://www.instagram.com/...",
    styleNotes: "Catatan gaya & preferensi",
    uploadInterior: "Upload foto kondisi ruangan saat ini, moodboard, atau denah bisa dilakukan setelah project dibuat, di halaman brief Anda.",
    uploadWebsite: "Upload logo, aset brand, atau screenshot website lama bisa dilakukan setelah project dibuat, di halaman brief Anda.",
    uploadDefault: "Upload logo, aset visual, atau file referensi bisa dilakukan setelah project dibuat, di halaman brief Anda.",
    understanding: "Memahami kebutuhan project Anda…",
    analyzingMarket: "Menganalisis target market…",
    designingWorkflow: "Merancang workflow AI yang optimal…",
    choosingDeliverables: "Memilih deliverable terbaik…",
    preparingPlan: "Menyiapkan rencana project…",
    analyzingTitle: "AI sedang menganalisis project Anda",
    analysisDone: "Analisis selesai",
    understandNeed: "Kami memahami kebutuhan Anda",
    workflowIntro: "AI kami akan menjalankan workflow berikut untuk project",
    workflowPlan: "AI Workflow Plan",
    ai: "✓ AI",
    choosePackage: "Pilih paket yang sesuai",
    continueConfirmation: "Lanjut ke Konfirmasi",
    confirmation: "Konfirmasi & mulai project",
    confirmationDesc: "Tim kami akan meninjau kebutuhan Anda dan mengirimkan penawaran dalam 1×24 jam.",
    summary: "Ringkasan Project",
    category: "Kategori",
    package: "Paket",
    mainDeliverable: "Deliverable utama",
    timeline: "Timeline",
    flexible: "Fleksibel",
    fullName: "Nama lengkap *",
    yourName: "Nama Anda",
    whatsapp: "WhatsApp (opsional)",
    creating: "Membuat project…",
    startMyProject: "Mulai Project Saya",
    continue: "Lanjut",
    analyzeAI: "Analisis AI",
    homepage: "Beranda",
    back: "Kembali",
    skip: "Lewati — isi referensi nanti",
    cancel: "Batal",
    changePackage: "Ganti paket",
    projectCreated: "Project Anda dibuat!",
    redirecting: "Mengalihkan ke halaman brief…",
    agreeContact: "Dengan melanjutkan, Anda menyetujui bahwa tim kami akan menghubungi Anda untuk diskusi lebih lanjut.",
  },
  en: {
    detected: "Detected",
    changeCategory: "Change category ↓",
    close: "↑ Close",
    projectCategory: "Project category",
    projectDescription: "Describe your project *",
    whatToCreate: "What to create",
    whatDoYouWant: "What would you like to create?",
    explainNeed: "Describe your needs. The more detail you provide, the more precise your AI workflow will be.",
    projectProfile: "Your project profile",
    tellBusiness: "Tell us about your business",
    adaptWorkflow: "Our AI will tailor the workflow to your",
    projectScale: " and project scale",
    businessScale: " business profile.",
    clientType: "Client / environment type",
    industry: "Industry",
    aboutRoom: "About the space & users",
    aboutRoomDesc: "These details help our AI understand the scale and function of the space to be designed.",
    targetMarket: "Who is your target market?",
    targetMarketDesc: "Understanding your audience helps our AI create content that resonates.",
    roomUsers: "Who will use this space most?",
    audience: "Target audience description *",
    geography: "Geographic reach",
    projectLocation: "Project location",
    projectGoal: "What is the goal of this project?",
    projectGoalDesc: "A clear goal produces more focused deliverables.",
    mainGoal: "Primary goal *",
    completionTarget: "Target completion time",
    referencesStyle: "References & style preferences",
    optionalShare: "Optional — share visual references or a",
    interiorDesigner: "interior designer",
    brand: "brand",
    referenceLink: "Reference links (website, Instagram, Behance, etc.)",
    interiorReferenceLink: "Reference links (Pinterest, Houzz, Instagram, etc.)",
    pasteLinks: "Paste one reference link per line. Example:\nhttps://www.pinterest.com/...\nhttps://www.instagram.com/...",
    styleNotes: "Style notes & preferences",
    uploadInterior: "You can upload current room photos, moodboards, or floor plans after the project is created, on your brief page.",
    uploadWebsite: "You can upload your logo, brand assets, or old website screenshots after the project is created, on your brief page.",
    uploadDefault: "You can upload your logo, visual assets, or reference files after the project is created, on your brief page.",
    understanding: "Understanding your project needs…",
    analyzingMarket: "Analyzing your target market…",
    designingWorkflow: "Designing the optimal AI workflow…",
    choosingDeliverables: "Selecting the best deliverables…",
    preparingPlan: "Preparing your project plan…",
    analyzingTitle: "AI is analyzing your project",
    analysisDone: "Analysis complete",
    understandNeed: "We understand what you need",
    workflowIntro: "Our AI will run the following workflow for your",
    workflowPlan: "AI Workflow Plan",
    ai: "✓ AI",
    choosePackage: "Choose the right package",
    continueConfirmation: "Continue to Confirmation",
    confirmation: "Confirm & start project",
    confirmationDesc: "Our team will review your needs and send a quotation within 24 hours.",
    summary: "Project Summary",
    category: "Category",
    package: "Package",
    mainDeliverable: "Main deliverable",
    timeline: "Timeline",
    flexible: "Flexible",
    fullName: "Full name *",
    yourName: "Your name",
    whatsapp: "WhatsApp (optional)",
    creating: "Creating project…",
    startMyProject: "Start My Project",
    continue: "Continue",
    analyzeAI: "Analyze with AI",
    homepage: "Home",
    back: "Back",
    skip: "Skip — add references later",
    cancel: "Cancel",
    changePackage: "Change package",
    projectCreated: "Your project is ready!",
    redirecting: "Redirecting to your brief…",
    agreeContact: "By continuing, you agree that our team may contact you to discuss your project.",
  },
};

function startText(lang: Lang, key: string) {
  return START_COPY[lang][key] ?? START_COPY.en[key] ?? key;
}

const CATEGORY_STYLE_PLACEHOLDER: Record<string, string> = {
  interior:          'Contoh: Konsep Japandi — kayu natural, linen krem, tanpa ornamen berlebihan. Hindari warna mencolok.',
  branding:          'Contoh: Warna dominan hitam dan emas, nuansa premium dan minimalis, menghindari warna cerah.',
  packaging:         'Contoh: Clean & premium, tipografi serif, warna earth tone. Referensi: Aesop, Le Labo.',
  fashion:           'Contoh: Modern-feminine, palet pastel dan nude, siluet bersih. Referensi: COS, Theory.',
  company_profile:   'Contoh: Profesional dan modern, warna biru navy & abu-abu, layout portrait A4.',
  pitch_deck:        'Contoh: Minimalis modern, dark mode, highlight kuning. Jangan terlalu banyak teks per slide.',
  social_media:      'Contoh: Mood hangat & cozy, preset filter keemasan, tipografi rounded. Referensi: @kompas.com.',
  website:           'Contoh: Bersih, whitespace luas, accent purple. Referensi: Stripe.com, Linear.app.',
  ai_image:          'Contoh: Editorial — pencahayaan studio lembut, background putih bersih, shadow dramatis.',
  creative_marketing:'Contoh: Bold & playful, warna kontras tinggi, headline besar. Inspirasi: Nike, Tokopedia campaign.',
};

const CATEGORY_STEP2: Record<string, {
  profileLabel: string;
  profilePlaceholder: string;
  industryOptions: string[];
  stageLabel: string;
  stageOptions: string[];
}> = {
  interior: {
    profileLabel: "Nama / brand studio (opsional)",
    profilePlaceholder: "Contoh: Keluarga Santoso atau Studio Interior ABC",
    industryOptions: ["Hunian Pribadi", "Hospitality (Hotel/Villa)", "F&B (Kafe/Restoran)", "Kantor / Korporat", "Retail / Showroom", "Lainnya"],
    stageLabel: "Jenis proyek interior",
    stageOptions: ["Proyek baru (belum ada ruangan)", "Renovasi (sudah ada ruangan)", "Dekorasi ulang (struktur tidak berubah)", "Showroom / display"],
  },
  website: {
    profileLabel: "Nama bisnis / brand *",
    profilePlaceholder: "Contoh: Kursus Desain Pak Budi",
    industryOptions: ["E-commerce / Toko Online", "Jasa & Konsultasi", "Teknologi / SaaS", "Pendidikan", "Media / Blog", "F&B", "Lainnya"],
    stageLabel: "Status website saat ini",
    stageOptions: ["Belum punya website", "Punya website, ingin redesign", "Menambahkan halaman baru", "Buat versi baru dari awal"],
  },
  social_media: {
    profileLabel: "Nama brand / akun *",
    profilePlaceholder: "Contoh: @kopi.nusantara",
    industryOptions: ["F&B", "Fashion & Beauty", "Teknologi", "Pendidikan", "Lifestyle", "Retail", "Lainnya"],
    stageLabel: "Status akun saat ini",
    stageOptions: ["Akun baru (0–1k followers)", "Sedang tumbuh (1k–10k)", "Sudah established (10k+)", "Akun brand besar / korporat"],
  },
  pitch_deck: {
    profileLabel: "Nama startup / perusahaan *",
    profilePlaceholder: "Contoh: Finku Technologies",
    industryOptions: ["Fintech", "Healthtech", "Edtech", "E-commerce", "SaaS / B2B", "Consumer Brand", "Lainnya"],
    stageLabel: "Tahap pendanaan",
    stageOptions: ["Pre-seed / bootstrapped", "Seed", "Series A", "Series B+", "Perusahaan mapan"],
  },
  default: {
    profileLabel: "Nama bisnis / brand *",
    profilePlaceholder: "Contoh: Aurora Fashion Studio",
    industryOptions: ["Fashion", "Retail", "F&B", "Teknologi", "Healthcare", "Property", "Pendidikan", "Jasa", "Lainnya"],
    stageLabel: "Tahap bisnis",
    stageOptions: ["Baru mulai (0–1 tahun)", "Berkembang (1–3 tahun)", "Mapan (3+ tahun)", "Enterprise"],
  },
};

const CATEGORY_STEP2_EN: typeof CATEGORY_STEP2 = {
  interior: {
    profileLabel: "Studio / brand name (optional)",
    profilePlaceholder: "Example: Santoso Family or ABC Interior Studio",
    industryOptions: ["Private residence", "Hospitality (Hotel/Villa)", "F&B (Café/Restaurant)", "Office / Corporate", "Retail / Showroom", "Other"],
    stageLabel: "Interior project type",
    stageOptions: ["New project (empty space)", "Renovation (existing space)", "Redecoration (no structural changes)", "Showroom / display"],
  },
  website: {
    profileLabel: "Business / brand name *",
    profilePlaceholder: "Example: Budi's Design Course",
    industryOptions: ["E-commerce / Online store", "Services & Consulting", "Technology / SaaS", "Education", "Media / Blog", "F&B", "Other"],
    stageLabel: "Current website status",
    stageOptions: ["No website yet", "Have a website, want a redesign", "Adding a new page", "Building a new version from scratch"],
  },
  social_media: {
    profileLabel: "Brand / account name *",
    profilePlaceholder: "Example: @coffee.nusantara",
    industryOptions: ["F&B", "Fashion & Beauty", "Technology", "Education", "Lifestyle", "Retail", "Other"],
    stageLabel: "Current account status",
    stageOptions: ["New account (0–1k followers)", "Growing (1k–10k)", "Established (10k+)", "Large brand / corporate account"],
  },
  pitch_deck: {
    profileLabel: "Startup / company name *",
    profilePlaceholder: "Example: Finku Technologies",
    industryOptions: ["Fintech", "Healthtech", "Edtech", "E-commerce", "SaaS / B2B", "Consumer Brand", "Other"],
    stageLabel: "Funding stage",
    stageOptions: ["Pre-seed / bootstrapped", "Seed", "Series A", "Series B+", "Established company"],
  },
  default: {
    profileLabel: "Business / brand name *",
    profilePlaceholder: "Example: Aurora Fashion Studio",
    industryOptions: ["Fashion", "Retail", "F&B", "Technology", "Healthcare", "Property", "Education", "Services", "Other"],
    stageLabel: "Business stage",
    stageOptions: ["Just starting (0–1 year)", "Growing (1–3 years)", "Established (3+ years)", "Enterprise"],
  },
};

const CATEGORY_STEP3: Record<string, { title: string; subtitle: string; audienceLabel: string; audiencePlaceholder: string }> = {
  interior: {
    title: "Tentang ruangan & pengguna",
    subtitle: "Detail ini membantu AI memahami skala dan fungsi ruangan yang akan didesain.",
    audienceLabel: "Siapa pengguna utama ruangan ini?",
    audiencePlaceholder: "Contoh: Keluarga dengan 2 anak, sering makan bersama, butuh meja 6 orang. Gaya hidup semi-formal.",
  },
  default: {
    title: "Siapa target market Anda?",
    subtitle: "Memahami audiens Anda membantu AI membuat konten yang beresonansi.",
    audienceLabel: "Deskripsi target audiens *",
    audiencePlaceholder: "Contoh: Wanita urban usia 25–35 tahun, berpenghasilan menengah-atas, peduli gaya hidup dan fashion premium.",
  },
};

const CATEGORY_STEP3_EN: typeof CATEGORY_STEP3 = {
  interior: {
    title: "About the space & users",
    subtitle: "These details help our AI understand the scale and function of the space to be designed.",
    audienceLabel: "Who will use this space most?",
    audiencePlaceholder: "Example: A family with two children who eat together often and needs a six-person table. Semi-formal lifestyle.",
  },
  default: {
    title: "Who is your target market?",
    subtitle: "Understanding your audience helps our AI create content that resonates.",
    audienceLabel: "Target audience description *",
    audiencePlaceholder: "Example: Urban women aged 25–35, upper-middle income, interested in premium lifestyle and fashion.",
  },
};

const CATEGORY_GOALS: Record<string, string[]> = {
  interior:           ["Desain hunian baru", "Renovasi ruangan", "Dekorasi ulang", "Desain kantor / komersial", "Showroom / display", "Lainnya"],
  website:            ["Buat website baru", "Redesign website lama", "Tambah fitur / halaman", "Optimalkan konversi", "Meningkatkan SEO", "Lainnya"],
  social_media:       ["Konsistensi konten", "Tingkatkan engagement", "Peluncuran produk / brand", "Bangun komunitas", "Lead generation", "Lainnya"],
  pitch_deck:         ["Fundraising investor", "Partnership / MOU", "Presentasi internal", "Demo Day / kompetisi", "IPO / go public", "Lainnya"],
  ai_image:           ["Foto produk katalog", "Campaign editorial", "Konten media sosial", "Iklan digital", "Lookbook / portofolio", "Lainnya"],
  company_profile:    ["Presentasi ke investor", "Pitching klien korporat", "Rekrutmen & employer branding", "Rebranding perusahaan", "Anniversary / milestone", "Lainnya"],
  default:            ["Membangun brand baru", "Rebranding", "Meningkatkan penjualan", "Ekspansi pasar", "Peluncuran produk", "Meningkatkan awareness", "Lainnya"],
};

const CATEGORY_GOALS_EN: Record<string, string[]> = {
  interior: ["New residential design", "Room renovation", "Redecoration", "Office / commercial design", "Showroom / display", "Other"],
  website: ["Build a new website", "Redesign an old website", "Add a feature / page", "Optimize conversions", "Improve SEO", "Other"],
  social_media: ["Consistent content", "Increase engagement", "Product / brand launch", "Build a community", "Lead generation", "Other"],
  pitch_deck: ["Investor fundraising", "Partnership / MOU", "Internal presentation", "Demo Day / competition", "IPO / go public", "Other"],
  ai_image: ["Product catalog photos", "Editorial campaign", "Social media content", "Digital advertising", "Lookbook / portfolio", "Other"],
  company_profile: ["Investor presentation", "Corporate-client pitch", "Recruitment & employer branding", "Company rebrand", "Anniversary / milestone", "Other"],
  default: ["Build a new brand", "Rebrand", "Increase sales", "Market expansion", "Product launch", "Increase awareness", "Other"],
};

/* ─────────────────────────────────────────────────────────
   ANIMATION VARIANTS
───────────────────────────────────────────────────────── */

const slideIn = {
  hidden: { opacity: 0, x: 32 },
  show:   { opacity: 1, x: 0, transition: { duration: 0.35, ease: [0.22, 1, 0.36, 1] as [number,number,number,number] } },
  exit:   { opacity: 0, x: -32, transition: { duration: 0.25 } },
};

const fadeUp = {
  hidden: { opacity: 0, y: 20 },
  show:   { opacity: 1, y: 0, transition: { duration: 0.4, ease: "easeOut" as const } },
};

/* ─────────────────────────────────────────────────────────
   HELPER — detect best category from a free-text query
───────────────────────────────────────────────────────── */

function findCategoryFromQuery(query: string): string {
  if (!query.trim()) return "branding";
  const q = query.toLowerCase();
  // Extended keyword map (covers common Indonesian + English terms)
  const extended: Record<string, string[]> = {
    interior:          ["ruang", "interior", "rumah", "kamar", "dapur", "kantor", "makan", "tidur", "apartemen", "villa", "cafe", "restoran", "lobby", "bedroom", "kitchen", "living", "dining"],
    branding:          ["brand", "logo", "identitas", "identity", "merek", "mark", "branding"],
    packaging:         ["packaging", "kemasan", "botol", "box", "wadah", "produk", "label"],
    fashion:           ["fashion", "baju", "pakaian", "koleksi", "clothing", "outfit", "busana"],
    company_profile:   ["company", "profil perusahaan", "company profile", "profil bisnis"],
    pitch_deck:        ["pitch", "deck", "investor", "presentation", "presentasi", "slide"],
    social_media:      ["social media", "instagram", "tiktok", "konten", "content", "feed", "story"],
    website:           ["website", "web", "landing page", "toko online", "e-commerce", "ecommerce"],
    ai_image:          ["foto", "gambar", "visual", "image", "campaign", "editorial", "photo"],
    creative_marketing:["marketing", "iklan", "ads", "promosi", "campaign", "digital marketing"],
  };

  let best = { id: "branding", score: 0 };
  for (const cat of PROJECT_CATEGORIES) {
    const allKw = [...(cat.keywords ?? []), ...(extended[cat.id] ?? [])];
    const score = allKw.reduce((n, kw) => n + (q.includes(kw) ? 2 : 0), 0);
    if (score > best.score) best = { id: cat.id, score };
  }
  return best.id;
}

/* ─────────────────────────────────────────────────────────
   HELPER — find the best-matching service from catalog
───────────────────────────────────────────────────────── */

function findService(
  services: CatalogService[],
  categoryId: string,
  query: string,
): CatalogService | null {
  if (!services.length) return null;
  const cat = PROJECT_CATEGORIES.find((c) => c.id === categoryId);
  const keywords = cat?.keywords ?? [];
  const searchTerms = [...keywords, ...query.toLowerCase().split(" ")].filter(Boolean);

  // Score each service
  const scored = services.map((s) => {
    const hay = `${s.serviceCode} ${s.serviceName} ${s.shortDescription}`.toLowerCase();
    const score = searchTerms.reduce((n, kw) => n + (hay.includes(kw) ? 1 : 0), 0);
    return { s, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.s ?? null;
}

/* ─────────────────────────────────────────────────────────
   WIZARD STATE
───────────────────────────────────────────────────────── */

type Phase =
  | "wizard"   // steps 1-5
  | "analysis" // AI thinking animation
  | "workflow" // show workflow + package pick
  | "contact"  // name/email/submit
  | "done";    // redirecting

interface WizardData {
  categoryId:   string;
  query:        string;   // free-text from landing
  // Step 1
  projectDesc:  string;
  // Step 2
  businessName: string;
  industry:     string;
  stage:        string;
  // Step 3
  targetMarket: string;
  geography:    string;
  // Step 4
  goals:        string;
  timeline:     string;
  // Step 5
  references:   string;
  styleNotes:   string;
  // Package
  package:      string;
  // Contact
  name:         string;
  email:        string;
  phone:        string;
}

/* ─────────────────────────────────────────────────────────
   SUB-COMPONENTS
───────────────────────────────────────────────────────── */

function StepIndicator({ step, total }: { step: number; total: number }) {
  return (
    <div className="flex items-center gap-2">
      {Array.from({ length: total }).map((_, i) => (
        <div
          key={i}
          className="h-1 rounded-full transition-all duration-500"
          style={{
            width: i + 1 === step ? 32 : 16,
            background: i + 1 <= step ? "#7C6EFA" : "rgba(124,110,250,0.20)",
          }}
        />
      ))}
      <span className="text-xs ml-1" style={{ color: "#4F6494" }}>
        {step} / {total}
      </span>
    </div>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <label className="block text-sm font-semibold mb-2" style={{ color: "#C8D0E8" }}>
      {children}
    </label>
  );
}

function Textarea({
  value,
  onChange,
  placeholder,
  rows = 3,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  rows?: number;
}) {
  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      rows={rows}
      className="w-full rounded-xl px-4 py-3 text-sm resize-none outline-none transition-all"
      style={{
        background: "rgba(13,21,38,0.80)",
        border: "1.5px solid #243352",
        color: "#F0F4FF",
        fontFamily: "inherit",
      }}
      onFocus={(e) => { e.currentTarget.style.borderColor = "#7C6EFA"; }}
      onBlur={(e) => { e.currentTarget.style.borderColor = "#243352"; }}
    />
  );
}

function Input({
  value,
  onChange,
  placeholder,
  type = "text",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className="w-full rounded-xl px-4 py-3 text-sm outline-none transition-all"
      style={{
        background: "rgba(13,21,38,0.80)",
        border: "1.5px solid #243352",
        color: "#F0F4FF",
        fontFamily: "inherit",
      }}
      onFocus={(e) => { e.currentTarget.style.borderColor = "#7C6EFA"; }}
      onBlur={(e) => { e.currentTarget.style.borderColor = "#243352"; }}
    />
  );
}

function SelectChip({
  value,
  options,
  onChange,
}: {
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((opt) => (
        <button
          key={opt}
          type="button"
          onClick={() => onChange(opt)}
          className="px-3 py-1.5 rounded-full text-sm font-medium transition-all"
          style={
            value === opt
              ? { background: "rgba(124,110,250,0.22)", color: "#9D91FB", border: "1.5px solid rgba(124,110,250,0.50)" }
              : { background: "rgba(13,21,38,0.80)", color: "#8B9BC4", border: "1.5px solid #243352" }
          }
        >
          {opt}
        </button>
      ))}
    </div>
  );
}

/* ─────────────────────────────────────────────────────────
   WIZARD STEPS
───────────────────────────────────────────────────────── */

function Step1({ data, onChange }: { data: WizardData; onChange: (k: keyof WizardData, v: string) => void }) {
  const cat = PROJECT_CATEGORIES.find((c) => c.id === data.categoryId);
  // Start collapsed (compact badge) when a category is already set; open grid when user wants to change
  const [showGrid, setShowGrid] = useState(false);

  return (
    <motion.div key="step1" variants={slideIn} initial="hidden" animate="show" exit="exit" className="space-y-6">
      <div>
        <p className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: "#4F6494" }}>
          Apa yang dibuat
        </p>
        <h2 className="text-2xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          Apa yang ingin Anda buat?
        </h2>
        <p className="text-sm" style={{ color: "#6B7FA8" }}>
          Jelaskan kebutuhan Anda. Semakin detail, semakin tepat workflow AI yang kami siapkan.
        </p>
      </div>

      {/* Category — compact badge (collapsed) or full grid */}
      <div>
        <FieldLabel>Kategori project</FieldLabel>
        {!showGrid ? (
          <div className="flex items-center justify-between px-4 py-3 rounded-xl"
            style={{ background: `${cat?.color ?? "#7C6EFA"}12`, border: `1.5px solid ${cat?.color ?? "#7C6EFA"}40` }}>
            <div className="flex items-center gap-2.5">
              <span className="text-xl">{cat?.emoji}</span>
              <span className="font-semibold text-sm" style={{ color: cat?.color ?? "#7C6EFA" }}>{cat?.label ?? "Project Kreatif"}</span>
              <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: `${cat?.color ?? "#7C6EFA"}22`, color: cat?.color ?? "#7C6EFA" }}>
                ✓ Terdeteksi
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowGrid(true)}
              className="text-xs font-medium transition-colors"
              style={{ color: "#6B7FA8" }}
              onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = "#F0F4FF"; }}
              onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = "#6B7FA8"; }}
            >
              Ganti kategori ↓
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2 max-h-60 overflow-y-auto pr-1">
              {PROJECT_CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => { onChange("categoryId", c.id); setShowGrid(false); }}
                  className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm font-medium transition-all text-left"
                  style={
                    data.categoryId === c.id
                      ? { background: `${c.color}18`, border: `1.5px solid ${c.color}44`, color: c.color }
                      : { background: "rgba(13,21,38,0.60)", border: "1.5px solid #243352", color: "#8B9BC4" }
                  }
                >
                  <span className="text-base">{c.emoji}</span>
                  <span className="truncate">{c.label}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setShowGrid(false)}
              className="text-xs font-medium"
              style={{ color: "#4F6494" }}
            >
              ↑ Tutup
            </button>
          </div>
        )}
      </div>

      <div>
        <FieldLabel>Deskripsi project Anda *</FieldLabel>
        <Textarea
          value={data.projectDesc || data.query}
          onChange={(v) => onChange("projectDesc", v)}
          placeholder={CATEGORY_DESC_PLACEHOLDER[data.categoryId] ?? CATEGORY_DESC_PLACEHOLDER.branding}
          rows={4}
        />
      </div>
    </motion.div>
  );
}

/* ── Shared context strip shown at top of steps 2-5 ── */
function ContextStrip({ data }: { data: WizardData }) {
  const cat = PROJECT_CATEGORIES.find((c) => c.id === data.categoryId);
  const desc = (data.projectDesc || data.query).trim();
  if (!cat || !desc) return null;
  return (
    <div className="flex items-center gap-2.5 px-3 py-2 rounded-xl mb-1"
      style={{ background: `${cat.color}0D`, border: `1px solid ${cat.color}28` }}>
      <span className="text-base shrink-0">{cat.emoji}</span>
      <div className="flex-1 min-w-0">
        <span className="text-xs font-semibold" style={{ color: cat.color }}>{cat.label}</span>
        <span className="text-xs mx-1.5" style={{ color: "#243352" }}>·</span>
        <span className="text-xs truncate" style={{ color: "#6B7FA8" }}>{desc.length > 60 ? desc.slice(0, 60) + "…" : desc}</span>
      </div>
    </div>
  );
}

function Step2({ data, onChange }: { data: WizardData; onChange: (k: keyof WizardData, v: string) => void }) {
  const cfg = CATEGORY_STEP2[data.categoryId] ?? CATEGORY_STEP2.default;
  const isRequired = cfg.profileLabel.includes("*");
  return (
    <motion.div key="step2" variants={slideIn} initial="hidden" animate="show" exit="exit" className="space-y-6">
      <ContextStrip data={data} />
      <div>
        <h2 className="text-2xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          {data.categoryId === "interior" ? "Profil proyek Anda" : "Ceritakan bisnis Anda"}
        </h2>
        <p className="text-sm" style={{ color: "#6B7FA8" }}>
          AI kami menyesuaikan workflow berdasarkan profil{data.categoryId === "interior" ? " dan skala proyek" : " bisnis"} Anda.
        </p>
      </div>

      <div className="space-y-4">
        <div>
          <FieldLabel>{cfg.profileLabel.replace(/\s*\*$/, "")} (opsional)</FieldLabel>
          <Input value={data.businessName} onChange={(v) => onChange("businessName", v)} placeholder={cfg.profilePlaceholder} />
        </div>
        <div>
          <FieldLabel>
            {data.categoryId === "interior" ? "Tipe klien / lingkungan" : "Industri"}
          </FieldLabel>
          <SelectChip
            value={data.industry}
            onChange={(v) => onChange("industry", v)}
            options={cfg.industryOptions}
          />
        </div>
        <div>
          <FieldLabel>{cfg.stageLabel}</FieldLabel>
          <SelectChip
            value={data.stage}
            onChange={(v) => onChange("stage", v)}
            options={cfg.stageOptions}
          />
        </div>
      </div>
    </motion.div>
  );
}

function Step3({ data, onChange }: { data: WizardData; onChange: (k: keyof WizardData, v: string) => void }) {
  const cfg = CATEGORY_STEP3[data.categoryId] ?? CATEGORY_STEP3.default;
  const showGeo = data.categoryId !== "interior";
  return (
    <motion.div key="step3" variants={slideIn} initial="hidden" animate="show" exit="exit" className="space-y-6">
      <ContextStrip data={data} />
      <div>
        <h2 className="text-2xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          {cfg.title}
        </h2>
        <p className="text-sm" style={{ color: "#6B7FA8" }}>{cfg.subtitle}</p>
      </div>

      <div className="space-y-4">
        <div>
          <FieldLabel>{cfg.audienceLabel.replace(/\s*\*$/, "")} (opsional)</FieldLabel>
          <Textarea
            value={data.targetMarket}
            onChange={(v) => onChange("targetMarket", v)}
            placeholder={cfg.audiencePlaceholder}
            rows={3}
          />
        </div>
        {showGeo && (
          <div>
            <FieldLabel>Jangkauan geografis</FieldLabel>
            <SelectChip
              value={data.geography}
              onChange={(v) => onChange("geography", v)}
              options={["Lokal (Kota)", "Nasional", "Regional (ASEAN)", "Global"]}
            />
          </div>
        )}
        {!showGeo && (
          <div>
            <FieldLabel>Lokasi proyek</FieldLabel>
            <SelectChip
              value={data.geography}
              onChange={(v) => onChange("geography", v)}
              options={["Jakarta", "Bandung", "Surabaya", "Bali", "Kota lain di Indonesia", "Luar negeri"]}
            />
          </div>
        )}
      </div>
    </motion.div>
  );
}

function Step4({ data, onChange }: { data: WizardData; onChange: (k: keyof WizardData, v: string) => void }) {
  const goals = CATEGORY_GOALS[data.categoryId] ?? CATEGORY_GOALS.default;
  return (
    <motion.div key="step4" variants={slideIn} initial="hidden" animate="show" exit="exit" className="space-y-6">
      <ContextStrip data={data} />
      <div>
        <h2 className="text-2xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          Apa tujuan project ini?
        </h2>
        <p className="text-sm" style={{ color: "#6B7FA8" }}>
          Tujuan yang jelas menghasilkan deliverable yang lebih tepat sasaran.
        </p>
      </div>

      <div className="space-y-4">
        <div>
          <FieldLabel>Tujuan utama (opsional)</FieldLabel>
          <SelectChip
            value={data.goals}
            onChange={(v) => {
              // Clear goals if user switches to a different category that changed options
              onChange("goals", v);
            }}
            options={goals}
          />
        </div>
        <div>
          <FieldLabel>Target waktu selesai</FieldLabel>
          <SelectChip
            value={data.timeline}
            onChange={(v) => onChange("timeline", v)}
            options={["ASAP (< 3 hari)", "1 minggu", "2 minggu", "1 bulan", "Fleksibel"]}
          />
        </div>
      </div>
    </motion.div>
  );
}

function Step5({ data, onChange }: { data: WizardData; onChange: (k: keyof WizardData, v: string) => void }) {
  const cat = PROJECT_CATEGORIES.find((c) => c.id === data.categoryId);
  const uploadHint = data.categoryId === "interior"
    ? "Upload foto kondisi ruangan saat ini, moodboard, atau denah bisa dilakukan setelah project dibuat, di halaman brief Anda."
    : data.categoryId === "website"
    ? "Upload logo, aset brand, atau screenshot website lama bisa dilakukan setelah project dibuat, di halaman brief Anda."
    : "Upload logo, aset visual, atau file referensi bisa dilakukan setelah project dibuat, di halaman brief Anda.";

  return (
    <motion.div key="step5" variants={slideIn} initial="hidden" animate="show" exit="exit" className="space-y-6">
      <ContextStrip data={data} />
      <div>
        <h2 className="text-2xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          Referensi & preferensi gaya
        </h2>
        <p className="text-sm" style={{ color: "#6B7FA8" }}>
          Opsional — bagikan referensi visual atau{" "}
          {data.categoryId === "interior" ? "desainer interior" : "brand"} yang Anda sukai.
        </p>
      </div>

      <div className="space-y-4">
        <div>
          <FieldLabel>
            {data.categoryId === "interior"
              ? "Link referensi (Pinterest, Houzz, Instagram, dll.)"
              : "Link referensi (website, Instagram, Behance, dll.)"}
          </FieldLabel>
          <Textarea
            value={data.references}
            onChange={(v) => onChange("references", v)}
            placeholder="Paste link referensi, satu per baris. Contoh:&#10;https://www.pinterest.com/...&#10;https://www.instagram.com/..."
            rows={3}
          />
        </div>
        <div>
          <FieldLabel>Catatan gaya & preferensi</FieldLabel>
          <Textarea
            value={data.styleNotes}
            onChange={(v) => onChange("styleNotes", v)}
            placeholder={CATEGORY_STYLE_PLACEHOLDER[data.categoryId] ?? CATEGORY_STYLE_PLACEHOLDER.branding}
            rows={3}
          />
        </div>

        {/* Upload hint */}
        <div className="flex items-start gap-3 px-4 py-3 rounded-xl"
          style={{ background: "rgba(124,110,250,0.06)", border: "1px dashed rgba(124,110,250,0.25)" }}>
          <Upload className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "#7C6EFA" }} />
          <p className="text-xs leading-relaxed" style={{ color: "#8B9BC4" }}>
            {uploadHint}
          </p>
        </div>
      </div>
    </motion.div>
  );
}

/* ─────────────────────────────────────────────────────────
   AI ANALYSIS SCREEN
───────────────────────────────────────────────────────── */

function AnalysisScreen({ categoryId }: { categoryId: string }) {
  const cat = PROJECT_CATEGORIES.find((c) => c.id === categoryId);
  const steps = [
    "Memahami kebutuhan project Anda…",
    "Menganalisis target market…",
    "Merancang workflow AI yang optimal…",
    "Memilih deliverable terbaik…",
    "Menyiapkan rencana project…",
  ];
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    if (idx >= steps.length - 1) return;
    const t = setTimeout(() => setIdx((i) => i + 1), 500);
    return () => clearTimeout(t);
  }, [idx]);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="flex flex-col items-center justify-center py-16 space-y-8"
    >
      {/* Animated orb */}
      <div className="relative w-24 h-24">
        <div className="absolute inset-0 rounded-full animate-ping"
          style={{ background: `${cat?.color ?? "#7C6EFA"}22`, animationDuration: "1.4s" }} />
        <div className="relative w-24 h-24 rounded-full flex items-center justify-center"
          style={{ background: `linear-gradient(135deg, ${cat?.color ?? "#7C6EFA"} 0%, #5F52D0 100%)`, boxShadow: `0 0 40px ${cat?.color ?? "#7C6EFA"}44` }}>
          <Sparkles className="w-10 h-10 text-white" />
        </div>
      </div>

      <div className="text-center space-y-2">
        <h2 className="text-xl font-bold" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          AI sedang menganalisis project Anda
        </h2>
        <AnimatePresence mode="wait">
          <motion.p
            key={idx}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.3 }}
            className="text-sm"
            style={{ color: "#8B9BC4" }}
          >
            {steps[idx]}
          </motion.p>
        </AnimatePresence>
      </div>

      {/* Progress */}
      <div className="w-64 h-1.5 rounded-full overflow-hidden" style={{ background: "rgba(124,110,250,0.15)" }}>
        <motion.div
          className="h-full rounded-full"
          style={{ background: cat?.color ?? "#7C6EFA" }}
          initial={{ width: "0%" }}
          animate={{ width: `${((idx + 1) / steps.length) * 100}%` }}
          transition={{ duration: 0.4 }}
        />
      </div>
    </motion.div>
  );
}

/* ─────────────────────────────────────────────────────────
   WORKFLOW + PACKAGE SCREEN
───────────────────────────────────────────────────────── */

function WorkflowPackageScreen({
  data,
  onChange,
  onNext,
}: {
  data: WizardData;
  onChange: (k: keyof WizardData, v: string) => void;
  onNext: () => void;
}) {
  const cat = PROJECT_CATEGORIES.find((c) => c.id === data.categoryId);
  const workflow = CATEGORY_WORKFLOWS[data.categoryId] ?? CATEGORY_WORKFLOWS.branding;

  return (
    <motion.div variants={fadeUp} initial="hidden" animate="show" className="space-y-8">
      {/* Header */}
      <div className="text-center">
        <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold mb-4"
          style={{ background: "rgba(16,185,129,0.10)", border: "1px solid rgba(16,185,129,0.30)", color: "#10B981" }}>
          <CheckCircle2 className="w-3.5 h-3.5" /> Analisis selesai
        </div>
        <h2 className="text-2xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          Kami memahami kebutuhan Anda
        </h2>
        <p className="text-sm" style={{ color: "#6B7FA8" }}>
          AI kami akan menjalankan workflow berikut untuk project {cat?.label ?? ""} Anda.
        </p>
      </div>

      {/* Workflow timeline */}
      <div className="rounded-2xl p-5 space-y-3"
        style={{ background: "rgba(13,21,38,0.80)", border: "1px solid #243352" }}>
        <div className="flex items-center gap-2 mb-4">
          <Cpu className="w-4 h-4" style={{ color: "#7C6EFA" }} />
          <span className="text-xs font-semibold uppercase tracking-wider" style={{ color: "#4F6494" }}>
            AI Workflow Plan
          </span>
        </div>
        {workflow.map((step, i) => (
          <div key={step} className="flex items-center gap-3">
            <div className="flex flex-col items-center shrink-0">
              <div className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold"
                style={{ background: `${cat?.color ?? "#7C6EFA"}22`, color: cat?.color ?? "#7C6EFA", border: `1px solid ${cat?.color ?? "#7C6EFA"}44` }}>
                {i + 1}
              </div>
              {i < workflow.length - 1 && (
                <div className="w-px h-5 mt-1" style={{ background: `${cat?.color ?? "#7C6EFA"}22` }} />
              )}
            </div>
            <div className="flex-1 flex items-center justify-between py-0.5">
              <span className="text-sm font-medium" style={{ color: "#C8D0E8" }}>{step}</span>
              <span className="text-xs px-2 py-0.5 rounded-full"
                style={{ background: "rgba(16,185,129,0.10)", color: "#10B981", border: "1px solid rgba(16,185,129,0.20)" }}>
                ✓ AI
              </span>
            </div>
          </div>
        ))}
      </div>

      {/* Package selection */}
      <div>
        <h3 className="text-base font-semibold mb-4" style={{ color: "#F0F4FF" }}>Pilih paket yang sesuai</h3>
        <div className="grid gap-3">
          {PACKAGE_TIERS.map((pkg) => (
            <button
              key={pkg.id}
              type="button"
              onClick={() => onChange("package", pkg.id)}
              className="w-full text-left rounded-2xl p-4 transition-all"
              style={
                data.package === pkg.id
                  ? { background: `${pkg.color}10`, border: `2px solid ${pkg.color}55`, boxShadow: `0 0 20px ${pkg.color}15` }
                  : { background: "rgba(13,21,38,0.60)", border: "2px solid #243352" }
              }
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="font-semibold text-sm" style={{ color: pkg.color }}>{pkg.name}</span>
                    {pkg.badge && (
                      <span className="text-xs px-2 py-0.5 rounded-full font-medium"
                        style={{ background: `${pkg.color}18`, color: pkg.color, border: `1px solid ${pkg.color}33` }}>
                        {pkg.badge}
                      </span>
                    )}
                  </div>
                  <ul className="space-y-1">
                    {pkg.features.map((f) => (
                      <li key={f} className="flex items-center gap-1.5 text-xs" style={{ color: "#8B9BC4" }}>
                        <CheckCircle2 className="w-3 h-3 shrink-0" style={{ color: pkg.color }} />
                        {f}
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 mt-1"
                  style={{ borderColor: data.package === pkg.id ? pkg.color : "#243352" }}>
                  {data.package === pkg.id && (
                    <div className="w-2.5 h-2.5 rounded-full" style={{ background: pkg.color }} />
                  )}
                </div>
              </div>
            </button>
          ))}
        </div>
      </div>

      <button
        onClick={onNext}
        disabled={!data.package}
        className="w-full py-3.5 rounded-xl font-semibold text-sm text-white flex items-center justify-center gap-2 transition-all"
        style={{
          background: data.package ? "linear-gradient(135deg, #7C6EFA 0%, #5F52D0 100%)" : "#243352",
          color: data.package ? "white" : "#4F6494",
          boxShadow: data.package ? "0 4px 20px rgba(124,110,250,0.35)" : "none",
        }}
      >
        Lanjut ke Konfirmasi <ArrowRight className="w-4 h-4" />
      </button>
    </motion.div>
  );
}

/* ─────────────────────────────────────────────────────────
   CONTACT + SUBMIT SCREEN
───────────────────────────────────────────────────────── */

function ContactScreen({
  data,
  onChange,
  onSubmit,
  loading,
  error,
}: {
  data: WizardData;
  onChange: (k: keyof WizardData, v: string) => void;
  onSubmit: () => void;
  loading: boolean;
  error: string | null;
}) {
  const cat = PROJECT_CATEGORIES.find((c) => c.id === data.categoryId);
  const pkg = PACKAGE_TIERS.find((p) => p.id === data.package);
  const workflow = CATEGORY_WORKFLOWS[data.categoryId] ?? [];

  return (
    <motion.div variants={fadeUp} initial="hidden" animate="show" className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
          Konfirmasi & mulai project
        </h2>
        <p className="text-sm" style={{ color: "#6B7FA8" }}>
          Tim kami akan meninjau kebutuhan Anda dan mengirimkan penawaran dalam 1×24 jam.
        </p>
      </div>

      {/* Summary card */}
      <div className="rounded-2xl p-4 space-y-3"
        style={{ background: "rgba(124,110,250,0.06)", border: "1px solid rgba(124,110,250,0.20)" }}>
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider mb-3" style={{ color: "#7C6EFA" }}>
          <Sparkles className="w-3.5 h-3.5" /> Ringkasan Project
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs">
          <div>
            <span style={{ color: "#4F6494" }}>Kategori</span>
            <p className="font-medium mt-0.5" style={{ color: "#C8D0E8" }}>{cat?.emoji} {cat?.label}</p>
          </div>
          <div>
            <span style={{ color: "#4F6494" }}>Paket</span>
            <p className="font-medium mt-0.5" style={{ color: pkg?.color ?? "#7C6EFA" }}>{pkg?.name}</p>
          </div>
          <div>
            <span style={{ color: "#4F6494" }}>Deliverable utama</span>
            <p className="font-medium mt-0.5" style={{ color: "#C8D0E8" }}>{workflow.slice(0, 3).join(", ")}</p>
          </div>
          <div>
            <span style={{ color: "#4F6494" }}>Timeline</span>
            <p className="font-medium mt-0.5" style={{ color: "#C8D0E8" }}>{data.timeline || "Fleksibel"}</p>
          </div>
        </div>
      </div>

      {/* Contact fields */}
      <div className="space-y-4">
        <div>
          <FieldLabel>Nama lengkap *</FieldLabel>
          <Input value={data.name} onChange={(v) => onChange("name", v)} placeholder="Nama Anda" />
        </div>
        <div>
          <FieldLabel>Email *</FieldLabel>
          <Input value={data.email} onChange={(v) => onChange("email", v)} placeholder="email@bisnis.com" type="email" />
        </div>
        <div>
          <FieldLabel>WhatsApp (opsional)</FieldLabel>
          <Input value={data.phone} onChange={(v) => onChange("phone", v)} placeholder="+62 812 xxxx xxxx" type="tel" />
        </div>
      </div>

      {error && (
        <div className="rounded-xl px-4 py-3 text-sm flex items-center gap-2"
          style={{ background: "rgba(239,68,68,0.10)", border: "1px solid rgba(239,68,68,0.25)", color: "#F87171" }}>
          <X className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      <button
        onClick={onSubmit}
        disabled={loading || !data.name || !data.email}
        className="w-full py-4 rounded-xl font-bold text-base text-white flex items-center justify-center gap-2 transition-all"
        style={{
          background: (!data.name || !data.email) ? "#243352" : "linear-gradient(135deg, #7C6EFA 0%, #5F52D0 100%)",
          color: (!data.name || !data.email) ? "#4F6494" : "white",
          boxShadow: (!data.name || !data.email) ? "none" : "0 4px 24px rgba(124,110,250,0.40)",
        }}
      >
        {loading ? (
          <><Loader2 className="w-4 h-4 animate-spin" /> Membuat project…</>
        ) : (
          <><Sparkles className="w-4 h-4" /> Mulai Project Saya <ArrowRight className="w-4 h-4" /></>
        )}
      </button>

      <p className="text-xs text-center" style={{ color: "#4F6494" }}>
        Dengan melanjutkan, Anda menyetujui bahwa tim kami akan menghubungi Anda untuk diskusi lebih lanjut.
      </p>
    </motion.div>
  );
}

/* ─────────────────────────────────────────────────────────
   MAIN PAGE
───────────────────────────────────────────────────────── */

export default function StartPage() {
  const search = useSearch();
  const params = new URLSearchParams(search);
  const [, navigate] = useLocation();

  const { data: catalogData } = usePublicCatalog();

  const [phase, setPhase] = useState<Phase>("wizard");
  const [step, setStep] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const queryParam    = decodeURIComponent(params.get("query") ?? "");
  const categoryParam = params.get("category");
  // Auto-detect category from free-text when none is specified in URL
  const initCategory  = categoryParam ?? (queryParam ? findCategoryFromQuery(queryParam) : "branding");

  const [data, setData] = useState<WizardData>({
    categoryId:   initCategory,
    query:        queryParam,
    projectDesc:  queryParam,
    businessName: "",
    industry:     "",
    stage:        "",
    targetMarket: "",
    geography:    "",
    goals:        "",
    timeline:     "",
    references:   "",
    styleNotes:   "",
    package:      "",
    name:         "",
    email:        "",
    phone:        "",
  });

  function handleChange(key: keyof WizardData, value: string) {
    setData((prev) => ({ ...prev, [key]: value }));
  }

  function canProceedStep() {
    // Only the user's core need is required here. Business profile, audience,
    // goals, timeline, and references are helpful context but can be completed
    // later in the brief. Avoid forcing users to answer the same questions twice.
    if (step === 1) return (data.projectDesc || data.query).trim().length > 5;
    return true;
  }

  function nextStep() {
    // One-question intake: ask only for the core need here. Optional business,
    // audience, goal, style, and reference details can be completed later.
    setPhase("analysis");
    setTimeout(() => setPhase("workflow"), 800);
  }

  function prevStep() {
    if (step > 1) setStep((s) => s - 1);
    else navigate("/");
  }

  async function handleSubmit() {
    if (!data.name.trim() || !data.email.trim()) return;
    setSubmitting(true);
    setSubmitError(null);

    try {
      // Find best-matching service from catalog
      const services = catalogData?.services ?? [];
      const service = findService(services, data.categoryId, data.projectDesc || data.query);

      if (!service) {
        throw new Error("Tidak ada layanan tersedia saat ini. Silakan coba lagi.");
      }

      const notes = [
        (data.projectDesc || data.query) ? `Kebutuhan: ${data.projectDesc || data.query}` : "",
        data.businessName ? `Bisnis: ${data.businessName}${data.industry ? ` (${data.industry})` : ""}${data.stage ? ` — ${data.stage}` : ""}` : "",
        data.targetMarket ? `Target: ${data.targetMarket}${data.geography ? ` [${data.geography}]` : ""}` : "",
        data.goals ? `Tujuan: ${data.goals}${data.timeline ? ` — ${data.timeline}` : ""}` : "",
        data.references ? `Referensi: ${data.references}` : "",
        data.styleNotes ? `Gaya: ${data.styleNotes}` : "",
      ].filter(Boolean).join("\n");

      const res = await fetch(`/api/ai/catalog/services/${service.id}/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerName:  data.name,
          customerEmail: data.email,
          customerPhone: data.phone || undefined,
          companyName:   data.businessName || undefined,
          notes,
        }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error ?? `Server error ${res.status}`);
      }

      const result = await res.json() as { requestId: string };

      // Carry answers forward so the customer never has to type the same
      // information again on the brief page. sessionStorage is intentionally
      // short-lived and scoped to this browser tab.
      const briefPrefill = {
        companyIndustry: data.industry,
        primaryGoal: data.goals || data.projectDesc || data.query,
        audienceDemographics: data.targetMarket,
        stylePreference: data.styleNotes,
        outputFormats: service.deliverables?.join(", ") || service.serviceName,
        deadline: data.timeline,
        referenceLinks: data.references,
      };
      try {
        sessionStorage.setItem(`brief_prefill_${result.requestId}`, JSON.stringify(briefPrefill));
      } catch { /* storage unavailable — brief still works normally */ }

      setPhase("done");
      // Redirect to brief page after a brief success state.
      setTimeout(() => navigate(`/request-service/${result.requestId}/brief`), 500);

    } catch (err) {
      setSubmitError((err as Error).message ?? "Terjadi kesalahan. Silakan coba lagi.");
      setSubmitting(false);
    }
  }

  // Determine back/nav behavior
  const isWizard = phase === "wizard";

  return (
    <div className="min-h-screen flex flex-col" style={{ background: "#060B18" }}>
      <SEOMeta
        title="Mulai Proyek Baru"
        description="Mulai proyek creative AI Anda bersama Creative Studio — ceritakan kebutuhan Anda dan AI kami merancang workflow yang tepat."
        noindex={true}
      />
      {/* Minimal header */}
      <header className="sticky top-0 z-50 px-4 md:px-8 h-14 flex items-center justify-between"
        style={{ background: "rgba(6,11,24,0.90)", backdropFilter: "blur(20px)", borderBottom: "1px solid rgba(30,48,87,0.60)" }}>
        <a href="/" className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg flex items-center justify-center"
            style={{ background: "linear-gradient(135deg, #7C6EFA 0%, #5F52D0 100%)" }}>
            <Diamond className="w-3.5 h-3.5 text-white" />
          </div>
          <span className="font-semibold text-sm" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
            Creative Studio
          </span>
        </a>

        {isWizard && (
          <div className="hidden sm:block">
            <StepIndicator step={1} total={1} />
          </div>
        )}

        <a href="/" className="text-xs flex items-center gap-1 transition-opacity hover:opacity-70" style={{ color: "#4F6494" }}>
          <X className="w-3.5 h-3.5" /> Batal
        </a>
      </header>

      {/* Background glow */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div style={{ position: "absolute", top: "-10%", right: "-5%", width: "50%", height: "60%", background: "radial-gradient(ellipse, rgba(124,110,250,0.10) 0%, transparent 70%)" }} />
        <div style={{ position: "absolute", bottom: "0%", left: "-5%", width: "40%", height: "50%", background: "radial-gradient(ellipse, rgba(34,211,238,0.05) 0%, transparent 65%)" }} />
      </div>

      {/* Main content */}
      <main className="relative z-10 flex-1 flex items-start justify-center px-4 py-8">
        <div className="w-full max-w-xl">

          {/* ── Wizard steps ── */}
          {phase === "wizard" && (
            <div className="space-y-6">
              {/* Step indicator (mobile) */}
              <div className="sm:hidden flex justify-center">
                <StepIndicator step={1} total={1} />
              </div>

              {/* Step label */}
              <div className="flex items-center gap-2 text-xs" style={{ color: "#4F6494" }}>
                <Zap className="w-3.5 h-3.5" style={{ color: "#7C6EFA" }} />
                {WIZARD_STEPS[step - 1].label}
              </div>

              {/* Active step */}
              <AnimatePresence mode="wait">
                {step === 1 && <Step1 key="s1" data={data} onChange={handleChange} />}
                {step === 2 && <Step2 key="s2" data={data} onChange={handleChange} />}
                {step === 3 && <Step3 key="s3" data={data} onChange={handleChange} />}
                {step === 4 && <Step4 key="s4" data={data} onChange={handleChange} />}
                {step === 5 && <Step5 key="s5" data={data} onChange={handleChange} />}
              </AnimatePresence>

              {/* Navigation */}
              <div className="flex items-center gap-3 pt-2">
                <button
                  onClick={prevStep}
                  className="flex items-center gap-1.5 px-4 py-3 rounded-xl text-sm font-medium transition-all"
                  style={{ background: "rgba(13,21,38,0.80)", border: "1.5px solid #243352", color: "#8B9BC4" }}
                >
                  <ArrowLeft className="w-4 h-4" />
                  {step === 1 ? "Beranda" : "Kembali"}
                </button>
                <button
                  onClick={nextStep}
                  disabled={!canProceedStep()}
                  className="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-semibold text-white transition-all"
                  style={{
                    background: canProceedStep() ? "linear-gradient(135deg, #7C6EFA 0%, #5F52D0 100%)" : "#243352",
                    color: canProceedStep() ? "white" : "#4F6494",
                    boxShadow: canProceedStep() ? "0 4px 20px rgba(124,110,250,0.30)" : "none",
                  }}
                >
                  <><Sparkles className="w-4 h-4" /> Lihat rekomendasi</>
                </button>
              </div>

              {/* Skip hint for optional steps */}
              {step === 5 && (
                <button onClick={nextStep} className="w-full text-xs text-center transition-opacity hover:opacity-70" style={{ color: "#4F6494" }}>
                  Lewati — isi referensi nanti
                </button>
              )}
            </div>
          )}

          {/* ── AI analysis ── */}
          {phase === "analysis" && (
            <AnalysisScreen categoryId={data.categoryId} />
          )}

          {/* ── Workflow + package ── */}
          {phase === "workflow" && (
            <WorkflowPackageScreen
              data={data}
              onChange={handleChange}
              onNext={() => setPhase("contact")}
            />
          )}

          {/* ── Contact + submit ── */}
          {phase === "contact" && (
            <div className="space-y-4">
              <button
                onClick={() => setPhase("workflow")}
                className="flex items-center gap-1.5 text-xs transition-opacity hover:opacity-70"
                style={{ color: "#4F6494" }}
              >
                <ArrowLeft className="w-3.5 h-3.5" /> Ganti paket
              </button>
              <ContactScreen
                data={data}
                onChange={handleChange}
                onSubmit={handleSubmit}
                loading={submitting}
                error={submitError}
              />
            </div>
          )}

          {/* ── Done ── */}
          {phase === "done" && (
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="flex flex-col items-center justify-center py-16 space-y-6 text-center"
            >
              <div className="w-20 h-20 rounded-full flex items-center justify-center"
                style={{ background: "rgba(16,185,129,0.15)", border: "2px solid rgba(16,185,129,0.40)" }}>
                <CheckCircle2 className="w-10 h-10" style={{ color: "#10B981" }} />
              </div>
              <div>
                <h2 className="text-xl font-bold mb-2" style={{ color: "#F0F4FF", fontFamily: "'Plus Jakarta Sans', sans-serif" }}>
                  Project Anda dibuat!
                </h2>
                <p className="text-sm" style={{ color: "#8B9BC4" }}>
                  Mengalihkan ke halaman brief…
                </p>
              </div>
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: "#7C6EFA" }} />
            </motion.div>
          )}
        </div>
      </main>
    </div>
  );
}
