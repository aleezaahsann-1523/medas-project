import express, { Request, Response, NextFunction } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import mongoose, { Schema } from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { GridFSBucket, ObjectId } from 'mongodb';

dotenv.config();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(__dirname, 'data');
const PRODUCTS_FILE = path.join(DATA_DIR, 'products.json');
const CATEGORIES_FILE = path.join(DATA_DIR, 'categories.json');
const INQUIRIES_FILE = path.join(DATA_DIR, 'inquiries.json');
const WATCH_VIDEOS_FILE = path.join(DATA_DIR, 'watch-videos.json');
const JWT_SECRET = process.env.JWT_SECRET || '';
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

const productSchema = new Schema({
  legacyId: { type: Number, index: true, sparse: true },
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, unique: true },
  permalink: String, sku: String, type: String, onSale: Boolean,
  isInStock: { type: Boolean, default: true },
  price: { type: Number, default: 0 }, regularPrice: Number, salePrice: Number,
  priceHtml: String, currency: { type: String, default: 'PKR' }, currencySymbol: { type: String, default: '₨' },
  averageRating: Number, reviewCount: Number,
  shortDescription: String, shortDescriptionText: String, description: String, descriptionText: String,
  keyFeatures: [String], specifications: [{ label: String, value: String }],
  technicalData: Schema.Types.Mixed, categories: [Schema.Types.Mixed], tags: [Schema.Types.Mixed],
  featuredImage: Schema.Types.Mixed, gallery: [Schema.Types.Mixed], videos: [Schema.Types.Mixed],
  isFeatured: Boolean
}, { timestamps: true, strict: false });
const ProductModel = mongoose.model('Product', productSchema);
const adminSchema = new Schema({ username: { type: String, unique: true, required: true }, passwordHash: { type: String, required: true } });
const AdminModel = mongoose.model('Admin', adminSchema);

function readJsonFile<T>(filePath: string, fallback: T): T {
  try { if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T; } catch (e) { console.error(e); }
  return fallback;
}
function writeJsonFile(filePath: string, data: unknown): boolean {
  try { fs.mkdirSync(path.dirname(filePath), { recursive: true }); fs.writeFileSync(filePath, JSON.stringify(data, null, 2)); return true; }
  catch (e) { console.error(e); return false; }
}
function auth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token || !JWT_SECRET) return res.status(401).json({ error: 'Authentication required' });
  try { (req as any).admin = jwt.verify(token, JWT_SECRET); next(); }
  catch { return res.status(401).json({ error: 'Session expired. Please log in again.' }); }
}
function slugify(value: string) { return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || `product-${Date.now()}`; }

async function startServer() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is missing. Add your MongoDB Atlas connection string to .env');
  const adminUsername = process.env.ADMIN_USERNAME || 'admin';
  const adminPassword = process.env.ADMIN_PASSWORD || 'Admin@77';
  const backupUsername = process.env.BACKUP_USERNAME || 'admin';
  const backupPassword = process.env.BACKUP_PASSWORD || 'Admin@77';
  if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be at least 32 characters.');
  await mongoose.connect(process.env.MONGODB_URI);
  console.log('Connected to MongoDB Atlas');

  if (await AdminModel.countDocuments() === 0) {
    await AdminModel.create({ username: adminUsername, passwordHash: await bcrypt.hash(adminPassword, 12) });
    console.log('Initial admin account created. Credentials are fixed; no password-change feature is provided.');
  } else {
    const configured = await AdminModel.findOne({ username: adminUsername });
    if (!configured) console.warn('An admin already exists. ADMIN_USERNAME in .env does not replace the existing admin.');
  }

  if (await ProductModel.estimatedDocumentCount() === 0) {
    const legacy = readJsonFile<any[]>(PRODUCTS_FILE, []);
    if (legacy.length) {
      await ProductModel.insertMany(legacy.map(p => ({ ...p, legacyId: p.id, _id: undefined })), { ordered: false });
      console.log(`Migrated ${legacy.length} existing products from data/products.json`);
    }
  }

  const app = express();
  app.use(express.json({ limit: '15mb' }));

  const SITE_URL = (process.env.SITE_URL || 'https://medas.pk').replace(/\/+$/, '');
  const xmlEscape = (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  const sendXml = (res: Response, body: string) => { res.type('application/xml; charset=utf-8'); res.setHeader('Cache-Control', 'public, max-age=900'); res.send(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`); };
  const activeProductFilter = { isActive: { $ne: false }, status: { $nin: ['draft', 'inactive', 'private'] } };
  app.get('/sitemap.xml', (_req, res) => sendXml(res, `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap><loc>${SITE_URL}/product-sitemap.xml</loc></sitemap>
    <sitemap><loc>${SITE_URL}/category-sitemap.xml</loc></sitemap>
    <sitemap><loc>${SITE_URL}/page-sitemap.xml</loc></sitemap>
  </sitemapindex>`));
  app.get('/product-sitemap.xml', async (_req, res) => {
    try {
      const products: any[] = await ProductModel.find(activeProductFilter).select('slug updatedAt featuredImage gallery name').sort({ slug: 1 }).lean();
      const urls = products.map(product => {
        const loc = `${SITE_URL}/product/${encodeURIComponent(product.slug)}`;
        const lastmod = product.updatedAt ? `<lastmod>${new Date(product.updatedAt).toISOString()}</lastmod>` : '';
        const images = [product.featuredImage, ...(product.gallery || [])].map((img: any) => typeof img === 'string' ? img : img?.url || img?.src).filter(Boolean);
        const imageXml = [...new Set(images)].map((url: string) => `<image:image><image:loc>${xmlEscape(new URL(url, SITE_URL).toString())}</image:loc><image:title>${xmlEscape(product.name)}</image:title></image:image>`).join('');
        return `<url><loc>${xmlEscape(loc)}</loc>${lastmod}${imageXml}</url>`;
      }).join('');
      sendXml(res, `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${urls}</urlset>`);
    } catch (error) { console.error('Product sitemap error:', error); res.status(500).send('Could not generate product sitemap'); }
  });
  app.get('/category-sitemap.xml', (_req, res) => {
    const categories: any[] = readJsonFile(CATEGORIES_FILE, []);
    const urls = categories.filter(c => c?.slug && c?.isActive !== false).map(c => `<url><loc>${xmlEscape(`${SITE_URL}/category/${encodeURIComponent(c.slug)}`)}</loc></url>`).join('');
    sendXml(res, `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  });
  app.get('/page-sitemap.xml', (_req, res) => {
    const pages = ['', '/shop', '/about', '/contact', '/reviews', '/reports'];
    const urls = pages.map(route => `<url><loc>${xmlEscape(`${SITE_URL}${route}`)}</loc></url>`).join('');
    sendXml(res, `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  });

  app.get('/api/health', (_req, res) => res.json({ status: 'ok', database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected' }));
  app.get('/api/categories', (_req, res) => res.json(readJsonFile(CATEGORIES_FILE, [])));
  app.get('/api/watch-videos', (_req, res) => res.json(readJsonFile(WATCH_VIDEOS_FILE, [])));
  app.put('/api/watch-videos', auth, (req, res) => {
    const videos = Array.isArray(req.body?.videos) ? req.body.videos.filter((v: any) => typeof v.url === 'string' && v.url.trim()) : [];
    if (!writeJsonFile(WATCH_VIDEOS_FILE, videos)) return res.status(500).json({ error: 'Could not save Watch Our Products videos.' });
    res.json(videos);
  });

  app.post('/api/admin/login', async (req, res) => {
    const { username, password, scope } = req.body || {};
    if (scope === 'backup') {
      if (username !== backupUsername || password !== backupPassword) return res.status(401).json({ error: 'Invalid backup username or password' });
      const token = jwt.sign({ sub: 'backup-access', username, role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
      return res.json({ success: true, token, user: { username, role: 'backup administrator' } });
    }
    const admin = await AdminModel.findOne({ username });
    if (!admin || typeof password !== 'string' || !(await bcrypt.compare(password, admin.passwordHash))) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    const token = jwt.sign({ sub: admin.id, username: admin.username, role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
    return res.json({ success: true, token, user: { username: admin.username, role: 'administrator' } });
  });

  app.get('/api/products', async (req, res) => {
    const { search = '', category = '', stock = 'all', sort = 'default', page = '1', limit = '12' } = req.query as Record<string, string>;
    const filter: any = {};
    if (search.trim()) filter.$or = [
      { name: { $regex: search.trim(), $options: 'i' } }, { slug: { $regex: search.trim(), $options: 'i' } },
      { sku: { $regex: search.trim(), $options: 'i' } }, { descriptionText: { $regex: search.trim(), $options: 'i' } },
      { shortDescriptionText: { $regex: search.trim(), $options: 'i' } }, { 'categories.name': { $regex: search.trim(), $options: 'i' } }
    ];
    if (category && category !== 'all') filter['categories.slug'] = { $regex: category, $options: 'i' };
    if (stock === 'in_stock') filter.isInStock = true;
    if (stock === 'out_of_stock') filter.isInStock = false;
    const sortMap: Record<string, any> = { name_asc: { name: 1 }, name_desc: { name: -1 }, price_asc: { price: 1 }, price_desc: { price: -1 }, rating: { averageRating: -1 } };
    const pageNum = Math.max(1, Number(page) || 1), limitNum = Math.min(100000, Math.max(1, Number(limit) || 12));
    const [total, docs] = await Promise.all([
      ProductModel.countDocuments(filter),
      ProductModel.find(filter).sort(sortMap[sort] || { isFeatured: -1, name: 1 }).skip((pageNum - 1) * limitNum).limit(limitNum).lean()
    ]);
    res.json({ items: docs.map(d => ({ ...d, id: d.legacyId ?? d._id.toString() })), total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) });
  });

  app.get('/api/products/:slugOrId', async (req, res) => {
    const param = req.params.slugOrId;
    const product: any = await ProductModel.findOne({ $or: [{ slug: param }, ...(mongoose.isValidObjectId(param) ? [{ _id: param }] : []), ...(Number.isFinite(Number(param)) ? [{ legacyId: Number(param) }] : [])] }).lean();
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const mainCat = product.categories?.[0]?.slug;
    const related = await ProductModel.find({ _id: { $ne: product._id }, ...(mainCat ? { 'categories.slug': mainCat } : {}) }).limit(4).lean();
    res.json({ product: { ...product, id: product.legacyId ?? product._id.toString() }, related: related.map((d: any) => ({ ...d, id: d.legacyId ?? d._id.toString() })) });
  });

  app.post('/api/products', auth, async (req, res) => {
    if (!req.body?.name?.trim()) return res.status(400).json({ error: 'Product name is required' });
    const slug = slugify(req.body.slug || req.body.name);
    if (await ProductModel.exists({ slug })) return res.status(409).json({ error: 'A product with this name/slug already exists' });
    const doc = await ProductModel.create({ ...req.body, slug, sku: req.body.sku || `MED-${Date.now()}`, gallery: req.body.gallery || [], videos: req.body.videos || [] });
    res.status(201).json({ ...doc.toObject(), id: doc._id.toString() });
  });

  app.put('/api/products/:id', auth, async (req, res) => {
    const id = req.params.id;
    const query = mongoose.isValidObjectId(id) ? { _id: id } : { legacyId: Number(id) };
    const update = { ...req.body };
    delete (update as any)._id; delete (update as any).id; delete (update as any).legacyId;
    const doc = await ProductModel.findOneAndUpdate(query, { $set: update }, { new: true, runValidators: true });
    if (!doc) return res.status(404).json({ error: 'Product not found' });
    res.json({ ...doc.toObject(), id: doc.legacyId ?? doc._id.toString() });
  });

  app.delete('/api/products/:id', auth, async (req, res) => {
    const id = req.params.id;
    const query = mongoose.isValidObjectId(id) ? { _id: id } : { legacyId: Number(id) };
    const result = await ProductModel.deleteOne(query);
    if (!result.deletedCount) return res.status(404).json({ error: 'Product not found' });
    res.json({ success: true });
  });

  // Store uploaded product images and videos in MongoDB Atlas GridFS.
  const mediaBucket = new GridFSBucket(mongoose.connection.db as any, { bucketName: 'productMedia' });

  app.post('/api/admin/upload', auth, upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Please choose a file' });
    const isVideo = req.file.mimetype.startsWith('video/');
    const isImage = req.file.mimetype.startsWith('image/');
    if (!isImage && !isVideo) return res.status(400).json({ error: 'Only image and video files are allowed' });
    const maxBytes = isVideo ? 100 * 1024 * 1024 : 15 * 1024 * 1024;
    if (req.file.size > maxBytes) return res.status(413).json({ error: isVideo ? 'Video must be 100 MB or smaller.' : 'Image must be 15 MB or smaller.' });
    try {
      const fileId = new ObjectId();
      const stream = mediaBucket.openUploadStream(req.file.originalname, {
        id: fileId,
        contentType: req.file.mimetype,
        metadata: { mediaType: isVideo ? 'video' : 'image', uploadedAt: new Date() }
      });
      stream.end(req.file.buffer);
      await new Promise<void>((resolve, reject) => {
        stream.once('finish', resolve);
        stream.once('error', reject);
      });
      res.status(201).json({
        url: `/api/media/${fileId.toString()}`,
        id: fileId.toString(),
        resourceType: isVideo ? 'video' : 'image',
        contentType: req.file.mimetype,
        bytes: req.file.size,
        filename: req.file.originalname
      });
    } catch (e: any) {
      console.error('GridFS upload failed:', e);
      res.status(500).json({ error: 'Media upload to MongoDB failed.' });
    }
  });

  // Public endpoint used by the storefront to display/play GridFS media.
  app.get('/api/media/:id', async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).send('Invalid media ID');
    try {
      const fileId = new ObjectId(req.params.id);
      const files = await mediaBucket.find({ _id: fileId }).limit(1).toArray();
      if (!files.length) return res.status(404).send('Media not found');
      const file = files[0];
      res.setHeader('Content-Type', file.contentType || 'application/octet-stream');
      res.setHeader('Content-Length', String(file.length));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      mediaBucket.openDownloadStream(fileId).on('error', (err) => {
        console.error('GridFS download failed:', err);
        if (!res.headersSent) res.status(500).end('Media read failed');
        else res.destroy(err);
      }).pipe(res);
    } catch (e) {
      console.error('GridFS media read failed:', e);
      res.status(500).send('Could not read media');
    }
  });

  app.post('/api/inquiries', (req, res) => {
    const inquiries = readJsonFile<any[]>(INQUIRIES_FILE, []);
    const { fullName, email, phone, organization, city, message, items } = req.body || {};
    if (!fullName || !phone) return res.status(400).json({ error: 'Full name and phone number are required' });
    const inquiry = { id: `INQ-${Date.now().toString(36).toUpperCase()}`, createdAt: new Date().toISOString(), fullName, email: email || '', phone, organization: organization || '', city: city || '', message: message || '', items: items || [], status: 'pending' };
    inquiries.unshift(inquiry); writeJsonFile(INQUIRIES_FILE, inquiries); res.status(201).json({ success: true, inquiry });
  });
  app.get('/api/inquiries', auth, (_req, res) => res.json(readJsonFile(INQUIRIES_FILE, [])));
  app.patch('/api/inquiries/:id', auth, (req, res) => {
    const inquiries = readJsonFile<any[]>(INQUIRIES_FILE, []);
    const inquiry = inquiries.find(i => i.id === req.params.id);
    if (!inquiry) return res.status(404).json({ error: 'Inquiry not found' });
    if (['pending', 'contacted', 'quoted', 'closed'].includes(req.body.status)) inquiry.status = req.body.status;
    writeJsonFile(INQUIRIES_FILE, inquiries); res.json(inquiry);
  });

  app.get('/api/export/csv', auth, async (_req, res) => {
    const rows: any[] = await ProductModel.find({}).sort({ name: 1 }).lean();
    const headers = ['id','name','sku','price','in_stock','categories','short_description','description','image','gallery','videos'];
    const cell = (value: unknown) => `"${String(value ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
    const lines = [headers.join(','), ...rows.map((p: any) => [
      p.legacyId ?? p._id, p.name, p.sku, p.price, p.isInStock,
      (p.categories || []).map((c: any) => c.name).join(' | '), p.shortDescriptionText || p.shortDescription,
      p.descriptionText || p.description, p.featuredImage?.src || '',
      JSON.stringify(p.gallery || []), JSON.stringify(p.videos || [])
    ].map(cell).join(','))];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="medas-products-all.csv"');
    res.send('\uFEFF' + lines.join('\r\n'));
  });
  app.get('/api/reports/:type', auth, (req, res) => {
    const files: Record<string, string> = { extraction: path.join(DATA_DIR, 'extraction-report.json'), missing: path.join(DATA_DIR, 'missing-data-report.json'), images: path.join(DATA_DIR, 'image-manifest.json'), urls: path.join(DATA_DIR, 'discovered-urls.json'), categories: path.join(DATA_DIR, 'categories.json') };
    const file = files[req.params.type]; if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'Report not found' });
    res.json(readJsonFile(file, {}));
  });

  const isProduction = process.env.NODE_ENV === 'production';
  if (!isProduction) {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }
  app.listen(PORT, '0.0.0.0', () => console.log(`Medas Medical server listening on ${PORT}`));
}
startServer().catch(err => { console.error('Server startup failed:', err); process.exit(1); });
