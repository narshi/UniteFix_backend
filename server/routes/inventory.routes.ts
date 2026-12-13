
import { Router } from "express";
import { storage } from "../storage";
import { insertProductSchema } from "@shared/schema";
import multer from "multer";
import ExcelJS from "exceljs";
import { rowsOf, addSheet, parseCsv, XLSX_MIME, type SheetRow } from "@shared/spreadsheet";
import { UploadRejected } from "../lib/upload-types";
import { z } from "zod";
import * as catalogService from "../services/product-catalog.service";

export const inventoryRouter = Router();

const GST_RATES = [0, 0.25, 3, 5, 18, 40];

/** The Shop groups products by store category: the text category picks (or, the first time, creates) the matching one. */
async function shopCategoryId(name: unknown): Promise<number | undefined> {
    const n = typeof name === "string" ? name.trim() : "";
    if (!n) return undefined;
    const { db } = await import("../db");
    const { productCategories } = await import("@shared/schema");
    const { sql } = await import("drizzle-orm");
    const [hit] = await db.select({ id: productCategories.id }).from(productCategories).where(sql`lower(${productCategories.name}) = lower(${n})`).limit(1);
    if (hit) return hit.id;
    const slug = n.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const [row] = await db.insert(productCategories).values({ name: n, slug }).onConflictDoNothing().returning({ id: productCategories.id });
    if (row) return row.id;
    const [again] = await db.select({ id: productCategories.id }).from(productCategories).where(sql`lower(${productCategories.name}) = lower(${n})`).limit(1);
    return again?.id;
}

/**
 * The Shop sells a product only if it can be invoiced: HSN 4/6/8 digits (goods, not a 99… SAC),
 * a GST rate GST allows, a whole-rupee price above zero and not above the MRP (Legal Metrology).
 * Returns the first problem, or null.
 */
function storeFieldProblem(p: any, current: any = {}): string | null {
    const m = { ...current, ...p };
    if (p.price !== undefined && !(Number.isInteger(p.price) && p.price > 0)) return 'Price is a whole number of rupees, more than zero.';
    if (p.mrp != null && !(Number.isInteger(p.mrp) && p.mrp > 0)) return 'MRP is a whole number of rupees.';
    if (m.price != null && m.mrp != null && m.price > m.mrp) return `The price (₹${m.price}) cannot be above the MRP (₹${m.mrp}).`;
    if (p.hsnCode != null && (!/^\d{4}(\d{2}){0,2}$/.test(p.hsnCode) || p.hsnCode.startsWith('99'))) return 'HSN is 4, 6 or 8 digits and is a goods code (not a 99… service code).';
    if (p.gstPercent != null && !GST_RATES.includes(Number(p.gstPercent))) return `GST rate must be one of ${GST_RATES.join(', ')}%.`;
    if (p.returnWindowDays !== undefined && !(Number.isInteger(p.returnWindowDays) && p.returnWindowDays >= 0 && p.returnWindowDays <= 30)) return 'Return window is 0 to 30 days.';
    if (p.weightGrams != null && !(Number.isInteger(p.weightGrams) && p.weightGrams >= 1 && p.weightGrams <= 35000)) return 'Packed weight is 1 to 35,000 grams (India Post limit).';
    for (const k of ['packageLengthCm', 'packageWidthCm', 'packageHeightCm']) if (p[k] != null && !(Number.isInteger(p[k]) && p[k] >= 1 && p[k] <= 150)) return 'Each side of the packed box is 1 to 150 cm.';
    return null;
}

// Configure multer for memory storage
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

/**
 * An uploaded spreadsheet: .xlsx (read with exceljs) or .csv. The old binary
 * .xls isn't read any more: Excel saves .xlsx by default.
 */
async function readSheets(file: { buffer: Buffer; originalname?: string; mimetype?: string }): Promise<{ names: string[]; rows: (name?: string) => SheetRow[] }> {
    const isCsv = /\.csv$/i.test(file.originalname ?? '') || file.mimetype === 'text/csv';
    if (isCsv) {
        const rows = parseCsv(file.buffer.toString('utf8'));
        return { names: ['Sheet1'], rows: () => rows };
    }
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(file.buffer as any); }
    catch { throw new UploadRejected('Upload an .xlsx or .csv file. (An old .xls? In Excel: File → Save As → Excel Workbook .xlsx.)'); }
    const names = wb.worksheets.map(w => w.name);
    return { names, rows: (name?: string) => rowsOf(name ? wb.getWorksheet(name) : wb.worksheets[0]) };
}

async function sendWorkbook(res: any, filename: string, sheets: Array<[string, SheetRow[]]>) {
    const wb = new ExcelJS.Workbook();
    for (const [name, rows] of sheets) addSheet(wb, name, rows);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.type(XLSX_MIME);
    res.send(buffer);
}

// ==================== LEGACY ENDPOINTS (preserved for admin dashboard compat) ====================

// GET all products (Admin view)
inventoryRouter.get("/", async (req, res, next) => {
    try {
        const products = await storage.getAdminProducts();
        res.json(products);
    } catch (error) {
        next(error);
    }
});

// GET products by category
inventoryRouter.get("/category/:category", async (req, res, next) => {
    try {
        const products = await storage.getProductsByCategory(req.params.category);
        res.json(products);
    } catch (error) {
        next(error);
    }
});

// POST create new product
inventoryRouter.post("/", async (req, res, next) => {
    try {
        const productData = insertProductSchema.parse(req.body);
        const problem = storeFieldProblem(productData);
        if (problem) return res.status(400).json({ message: problem });
        const categoryId = await shopCategoryId(productData.category);
        const product = await storage.createProduct({ ...productData, ...(categoryId ? { categoryId } : {}) });
        res.status(201).json(product);
    } catch (error) {
        next(error);
    }
});

// PATCH update product
inventoryRouter.patch("/:id", async (req, res, next) => {
    try {
        const id = parseInt(req.params.id);
        const updates = insertProductSchema.partial().parse(req.body);
        const problem = storeFieldProblem(updates, await storage.getProduct(id));
        if (problem) return res.status(400).json({ message: problem });
        const categoryId = updates.category !== undefined ? await shopCategoryId(updates.category) : undefined;
        const updated = await storage.updateProduct(id, { ...updates, ...(categoryId ? { categoryId } : {}) });
        if (!updated) {
            return res.status(404).json({ message: "Product not found" });
        }
        res.json(updated);
    } catch (error) {
        next(error);
    }
});

// DELETE product (Soft delete)
inventoryRouter.delete("/:id", async (req, res, next) => {
    try {
        const id = parseInt(req.params.id);
        const success = await storage.deleteProduct(id);
        if (!success) {
            return res.status(404).json({ message: "Product not found" });
        }
        res.sendStatus(204);
    } catch (error) {
        next(error);
    }
});

// POST delete several products at once — the same soft delete as one (hidden
// from inventory and the Shop; orders already placed keep their lines).
inventoryRouter.post("/bulk-delete", async (req, res, next) => {
    try {
        const b = z.object({ ids: z.array(z.number().int().positive()).min(1).max(500) }).safeParse(req.body);
        if (!b.success) return res.status(400).json({ message: "Choose the products to delete." });
        const ids = Array.from(new Set(b.data.ids));
        const { db } = await import("../db");
        const { products } = await import("@shared/schema");
        const { and, eq, inArray } = await import("drizzle-orm");
        const gone = await db.update(products).set({ isActive: false })
            .where(and(inArray(products.id, ids), eq(products.isActive, true)))
            .returning({ id: products.id, name: products.name });
        const { recordAudit } = await import("../lib/audit");
        const adminId = (req as any).admin?.userId ?? null;
        for (const p of gone) {
            await recordAudit({ entityType: 'product', entityId: p.id, action: 'product_deleted', changedBy: adminId, metadata: { name: p.name, bulk: ids.length } });
        }
        res.json({ deleted: gone.length, ids: gone.map(p => p.id) });
    } catch (error) {
        next(error);
    }
});

// ==================== CATEGORIES ====================

inventoryRouter.get("/categories", async (req, res, next) => {
    try {
        const activeOnly = req.query.active !== 'false';
        const categories = await catalogService.getCategories(activeOnly);
        res.json({ success: true, data: categories });
    } catch (error) {
        next(error);
    }
});

inventoryRouter.post("/categories", async (req, res, next) => {
    try {
        const { name, description, iconUrl, sortOrder } = req.body;
        if (!name) return res.status(400).json({ success: false, message: "Category name is required" });

        const slug = name.toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').trim();
        const category = await catalogService.createCategory({ name, slug, description, iconUrl, sortOrder });
        res.status(201).json({ success: true, data: category });
    } catch (error) {
        next(error);
    }
});

inventoryRouter.patch("/categories/:id", async (req, res, next) => {
    try {
        const id = parseInt(req.params.id);
        const updated = await catalogService.updateCategory(id, req.body);
        if (!updated) return res.status(404).json({ success: false, message: "Category not found" });
        res.json({ success: true, data: updated });
    } catch (error) {
        next(error);
    }
});

// ==================== BRANDS ====================

inventoryRouter.get("/brands", async (req, res, next) => {
    try {
        const categoryId = req.query.categoryId ? parseInt(req.query.categoryId as string) : undefined;
        const brands = await catalogService.getBrands(categoryId);
        res.json({ success: true, data: brands });
    } catch (error) {
        next(error);
    }
});

inventoryRouter.post("/brands", async (req, res, next) => {
    try {
        const { name, categoryId, logoUrl } = req.body;
        if (!name) return res.status(400).json({ success: false, message: "Brand name is required" });

        const slug = name.toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').trim();
        const brand = await catalogService.createBrand({ name, slug, categoryId, logoUrl });
        res.status(201).json({ success: true, data: brand });
    } catch (error) {
        next(error);
    }
});

inventoryRouter.patch("/brands/:id", async (req, res, next) => {
    try {
        const id = parseInt(req.params.id);
        const updated = await catalogService.updateBrand(id, req.body);
        if (!updated) return res.status(404).json({ success: false, message: "Brand not found" });
        res.json({ success: true, data: updated });
    } catch (error) {
        next(error);
    }
});

// ==================== VARIANTS ====================

inventoryRouter.get("/:productId/variants", async (req, res, next) => {
    try {
        const productId = parseInt(req.params.productId);
        const variants = await catalogService.getVariantsByProductId(productId);
        res.json({ success: true, data: variants });
    } catch (error) {
        next(error);
    }
});

inventoryRouter.post("/:productId/variants", async (req, res, next) => {
    try {
        const productId = parseInt(req.params.productId);
        const { sku, variantLabel, price, stock, mrp, attributes, lowStockThreshold } = req.body;

        if (!sku || !variantLabel || !price) {
            return res.status(400).json({ success: false, message: "sku, variantLabel, and price are required" });
        }

        const variant = await catalogService.createVariant({
            productId, sku, variantLabel,
            price: Number(price),
            stock: Number(stock || 0),
            mrp: mrp ? Number(mrp) : undefined,
            attributes: attributes || null,
            lowStockThreshold: lowStockThreshold ? Number(lowStockThreshold) : undefined,
        });
        res.status(201).json({ success: true, data: variant });
    } catch (error) {
        next(error);
    }
});

inventoryRouter.patch("/variants/:id", async (req, res, next) => {
    try {
        const id = parseInt(req.params.id);
        const updated = await catalogService.updateVariant(id, req.body);
        if (!updated) return res.status(404).json({ success: false, message: "Variant not found" });
        res.json({ success: true, data: updated });
    } catch (error) {
        next(error);
    }
});

// Stock update: PATCH /api/admin/inventory/variants/:id/stock
inventoryRouter.patch("/variants/:id/stock", async (req, res, next) => {
    try {
        const id = parseInt(req.params.id);
        const { quantity } = req.body; // positive = add stock, negative = remove

        if (quantity === undefined || isNaN(Number(quantity))) {
            return res.status(400).json({ success: false, message: "quantity is required (positive to add, negative to remove)" });
        }

        const updated = await catalogService.updateVariantStock(id, Number(quantity), "admin");
        res.json({ success: true, data: updated });
    } catch (error: any) {
        if (error.message === "Variant not found") {
            return res.status(404).json({ success: false, message: error.message });
        }
        if (error.message === "Insufficient stock") {
            return res.status(400).json({ success: false, message: error.message });
        }
        next(error);
    }
});

// ==================== IMAGES ====================

inventoryRouter.post("/:productId/images", async (req, res, next) => {
    try {
        const productId = parseInt(req.params.productId);
        const { imageUrl, variantId, source, sortOrder, isPrimary } = req.body;

        if (!imageUrl) {
            return res.status(400).json({ success: false, message: "imageUrl is required" });
        }

        const image = await catalogService.addProductImage({
            productId,
            variantId: variantId ? Number(variantId) : null,
            imageUrl,
            source: source || 'external',
            sortOrder: sortOrder ? Number(sortOrder) : 0,
            isPrimary: isPrimary || false,
        });
        res.status(201).json({ success: true, data: image });
    } catch (error) {
        next(error);
    }
});

inventoryRouter.delete("/images/:id", async (req, res, next) => {
    try {
        const id = parseInt(req.params.id);
        const deleted = await catalogService.deleteProductImage(id);
        if (!deleted) return res.status(404).json({ success: false, message: "Image not found" });
        res.json({ success: true, message: "Image deleted" });
    } catch (error) {
        next(error);
    }
});

// ==================== LOW STOCK ALERTS ====================

inventoryRouter.get("/low-stock", async (req, res, next) => {
    try {
        const lowStockItems = await catalogService.getLowStockVariants();
        res.json({ success: true, data: lowStockItems, count: lowStockItems.length });
    } catch (error) {
        next(error);
    }
});

// ==================== TEMPLATE & BULK IMPORT ====================

// GET template — new 3-sheet format for catalog import
inventoryRouter.get("/template", async (req, res, next) => {
  try {

    // Sheet 1: Products
    const productsTemplate = [
        {
            product_ref: "PROD-001",
            category: "Laptops",
            brand: "Dell",
            name: "Dell Inspiron 15 R6565",
            description: "15.6 inch FHD AMD Ryzen 5 laptop",
            specifications: "Display:15.6 FHD,Processor:AMD Ryzen 5,OS:Windows 11",
            thumbnail_url: "https://example.com/dell-inspiron.jpg"
        },
        {
            product_ref: "PROD-002",
            category: "CC Cameras",
            brand: "Hikvision",
            name: "Hikvision DS-2CE1AD0T",
            description: "2MP Turbo HD Indoor Camera",
            specifications: "Resolution:2MP,Night Vision:20m,Type:Dome",
            thumbnail_url: "https://example.com/hikvision-cam.jpg"
        },
    ];

    // Sheet 2: Variants
    const variantsTemplate = [
        {
            product_ref: "PROD-001",
            sku: "DELL-INS15-8G-256S",
            variant_label: "8GB RAM / 256GB SSD",
            price: 45999,
            mrp: 52999,
            stock: 12,
            attributes: "RAM:8GB,SSD:256GB",
        },
        {
            product_ref: "PROD-001",
            sku: "DELL-INS15-16G-512S",
            variant_label: "16GB RAM / 512GB SSD",
            price: 55999,
            mrp: 64999,
            stock: 5,
            attributes: "RAM:16GB,SSD:512GB",
        },
        {
            product_ref: "PROD-002",
            sku: "HIK-2CE1AD-2MP",
            variant_label: "2MP Standard",
            price: 2499,
            mrp: 3200,
            stock: 12,
            attributes: "Resolution:2MP",
        },
    ];

    // Sheet 3: Images
    const imagesTemplate = [
        {
            product_ref: "PROD-001",
            variant_sku: "",
            image_url: "https://m.media-amazon.com/images/dell-front.jpg",
            is_primary: "Yes",
        },
        {
            product_ref: "PROD-001",
            variant_sku: "",
            image_url: "https://m.media-amazon.com/images/dell-side.jpg",
            is_primary: "No",
        },
        {
            product_ref: "PROD-002",
            variant_sku: "HIK-2CE1AD-2MP",
            image_url: "https://www.hikvision.com/camera-box.jpg",
            is_primary: "Yes",
        },
    ];

    await sendWorkbook(res, "product_catalog_template.xlsx", [["Products", productsTemplate], ["Variants", variantsTemplate], ["Images", imagesTemplate]]);
  } catch (error) { next(error); }
});

// GET stock update template
inventoryRouter.get("/stock-template", async (req, res, next) => {
  try {
    const template = [
        { sku: "DELL-INS15-8G-256S", add_quantity: 12 },
        { sku: "HIK-2CE1AD-2MP", add_quantity: 10 },
    ];

    await sendWorkbook(res, "stock_update_template.xlsx", [["Stock Update", template]]);
  } catch (error) { next(error); }
});

// POST Export Selected Products
inventoryRouter.post("/export", async (req, res, next) => {
    try {
        const { ids } = req.body; // Array of product IDs
        let products = await storage.getAdminProducts();

        if (ids && Array.isArray(ids) && ids.length > 0) {
            products = products.filter(p => ids.includes(p.id));
        }

        const data = products.map(p => ({
            "ID": p.id,
            "Name": p.name,
            "Category": p.category,
            "Price": p.price,
            "Stock": p.stock,
            "Active": p.isActive ? "Yes" : "No",
            "Images": Array.isArray(p.images) ? p.images.join(", ") : p.images
        }));

        await sendWorkbook(res, "inventory_export.xlsx", [["Inventory", data]]);
    } catch (error) {
        next(error);
    }
});

// POST Bulk Import (NEW: 3-sheet catalog import)
inventoryRouter.post("/import", upload.single("file"), async (req, res, next) => {
    try {
        const file = (req as any).file;
        if (!file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const workbook = await readSheets(file);

        // Check if this is the new 3-sheet format or legacy single-sheet
        if (workbook.names.includes("Products") && workbook.names.includes("Variants")) {
            // New catalog import
            const productRows = workbook.rows("Products") as any[];
            const variantRows = workbook.rows("Variants") as any[];
            const imageRows = workbook.names.includes("Images") ? workbook.rows("Images") as any[] : [];

            const result = await catalogService.bulkImportProducts(productRows, variantRows, imageRows);

            res.json({
                success: true,
                message: `Import completed. Products: ${result.products_created}, Variants: ${result.variants_created}, Images: ${result.images_linked}`,
                details: result,
            });
        } else {
            // Legacy single-sheet import (backward compat)
            const data = workbook.rows();

            const results = {
                success: 0,
                failed: 0,
                errors: [] as string[]
            };

            for (let i = 0; i < data.length; i++) {
                const row = data[i];
                try {
                    const rowData = row as any;
                    const images = rowData.images ? rowData.images.split(",").map((s: string) => s.trim()) : [];

                    const product = insertProductSchema.parse({
                        name: rowData.name,
                        description: rowData.description,
                        price: Number(rowData.price),
                        category: rowData.category,
                        stock: Number(rowData.stock || 0),
                        images: images,
                        isActive: true
                    });

                    await storage.createProduct(product);
                    results.success++;
                } catch (error: any) {
                    results.failed++;
                    results.errors.push(`Row ${i + 2}: ${error.message}`);
                }
            }

            res.json({
                success: true,
                message: `Import completed. Success: ${results.success}, Failed: ${results.failed}`,
                details: results
            });
        }

    } catch (error) {
        next(error);
    }
});

// POST Bulk Stock Update
inventoryRouter.post("/stock-update", upload.single("file"), async (req, res, next) => {
    try {
        const file = (req as any).file;
        if (!file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const data = (await readSheets(file)).rows() as any[];

        const updates = data.map(row => ({
            sku: String(row.sku),
            addQuantity: Number(row.add_quantity || 0),
        }));

        const result = await catalogService.bulkUpdateStock(updates, "admin-bulk");

        res.json({
            success: true,
            message: `Stock update completed. Success: ${result.success}, Failed: ${result.failed}`,
            details: result,
        });
    } catch (error) {
        next(error);
    }
});

export function registerInventoryRoutes(app: any) {
    app.use("/api/admin/inventory", inventoryRouter);
}
