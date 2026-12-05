
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  useClientTableQuery, DataToolbar, DataPagination, SortableHeader,
} from "@/components/admin/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiRequest } from "@/lib/queryClient";
import { useState, useRef } from "react";
import { useToast } from "@/hooks/use-toast";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea"; // Assuming Textarea exists
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

interface Product {
    id: number;
    name: string;
    description: string;
    price: number;
    category: string;
    stock: number;
    images: string[];
    isActive: boolean;
    mrp: number | null; hsnCode: string | null; gstPercent: string | null; countryOfOrigin: string | null; manufacturer: string | null;
    netQuantity: string | null; returnWindowDays: number | null; warrantyMonths: number | null; warrantyBy: string | null;
    weightGrams?: number | null; packageLengthCm?: number | null; packageWidthCm?: number | null; packageHeightCm?: number | null;
}

const CATEGORIES = ["Computer", "Computer Accessories", "Computer Parts", "CC Camera", "Camera Parts", "Water Purifier", "Purifier Parts", "Spices & Masalas", "Dry Fruits & Nuts", "Home-made Food", "Other"];

const GST_RATES = [0, 0.25, 3, 5, 18, 40];

/** apiRequest throws "400: {json}"; show the server's own sentence. */
function serverMessage(e: unknown): string {
    const m = String((e as any)?.message ?? e ?? "");
    const i = m.indexOf("{");
    if (i >= 0) { try { const j = JSON.parse(m.slice(i)); if (j?.message) return String(j.message); } catch { /* not JSON */ } }
    return m.replace(/^\d{3}:\s*/, "") || "Something went wrong. Try again.";
}
const BLANK_FORM = {
    name: '', description: '', price: '', category: 'Computer', stock: '', images: '', // images: comma separated URLs
    mrp: '', hsnCode: '', gstPercent: '', countryOfOrigin: 'India', manufacturer: '', netQuantity: '',
    returnWindowDays: '2', warrantyMonths: '', warrantyBy: 'manufacturer',
    weightGrams: '', packageLengthCm: '', packageWidthCm: '', packageHeightCm: '',
};

export default function InventoryPage() {
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isImportModalOpen, setIsImportModalOpen] = useState(false);
    // Inventory is configuration data with inline stock editing and optimistic
    // updates, so it stays a single fetch and is filtered/sorted/paged in memory.
    const table = useClientTableQuery<Product>({
        defaultSort: "name",
        defaultOrder: "asc",
        defaultLimit: 25,
        initialFilters: { category: "all" },
        searchFields: (p) => [p.name, (p as any).sku, (p as any).brand, p.category],
        dateField: (p) => (p as any).createdAt,
    });
    const [selectedProducts, setSelectedProducts] = useState<number[]>([]);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const [editingProduct, setEditingProduct] = useState<Product | null>(null);
    const [formData, setFormData] = useState({ ...BLANK_FORM });

    const { data: products, isLoading } = useQuery<Product[]>({
        queryKey: ["/api/admin/inventory"],
    });

    const { rows: filteredProducts, pagination } = table.apply(products ?? []);

    const handleSelectAll = (checked: boolean) => {
        if (checked && filteredProducts) {
            setSelectedProducts(filteredProducts.map(p => p.id));
        } else {
            setSelectedProducts([]);
        }
    };

    const handleSelectOne = (id: number, checked: boolean) => {
        if (checked) {
            setSelectedProducts(prev => [...prev, id]);
        } else {
            setSelectedProducts(prev => prev.filter(p => p !== id));
        }
    };

    const handleExportSelected = async () => {
        try {
            const token = localStorage.getItem("adminToken");
            const res = await fetch("/api/admin/inventory/export", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": token ? `Bearer ${token}` : ""
                },
                body: JSON.stringify({ ids: selectedProducts })
            });

            if (!res.ok) throw new Error("Export failed");

            const blob = await res.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `inventory_export_${new Date().toISOString().split('T')[0]}.xlsx`;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);

            toast({ title: "Export successful" });
        } catch (error) {
            toast({ title: "Export failed", variant: "destructive" });
        }
    };

    const saveProductMutation = useMutation({
        mutationFn: async (data: any) => {
            // Store fields: without an HSN code and GST rate a product cannot be invoiced, so the Shop does not list it.
            const num = (v: string) => (v.trim() === '' ? null : Number(v));
            const payload = {
                name: data.name, description: data.description, category: data.category,
                price: parseInt(data.price),
                stock: parseInt(data.stock),
                images: data.images.split(',').map((s: string) => s.trim()).filter((s: string) => s),
                mrp: num(data.mrp), hsnCode: data.hsnCode.trim() || null, gstPercent: data.gstPercent === '' ? null : data.gstPercent,
                countryOfOrigin: data.countryOfOrigin.trim() || null, manufacturer: data.manufacturer.trim() || null, netQuantity: data.netQuantity.trim() || null,
                returnWindowDays: Number(data.returnWindowDays), warrantyMonths: num(data.warrantyMonths),
                warrantyBy: data.warrantyMonths.trim() ? data.warrantyBy : 'none',
                weightGrams: num(data.weightGrams), packageLengthCm: num(data.packageLengthCm), packageWidthCm: num(data.packageWidthCm), packageHeightCm: num(data.packageHeightCm),
                isActive: true
            };

            if (editingProduct) {
                return await apiRequest("PATCH", `/api/admin/inventory/${editingProduct.id}`, payload);
            } else {
                return await apiRequest("POST", "/api/admin/inventory", payload);
            }
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ["/api/admin/inventory"] });
            setIsAddModalOpen(false);
            setEditingProduct(null);
            setFormData({ ...BLANK_FORM });
            toast({ title: `Product ${editingProduct ? 'updated' : 'added'} successfully` });
        },
        onError: (error: any) => {
            toast({ title: "Not saved", description: serverMessage(error), variant: "destructive" });
        }
    });

    const deleteProductMutation = useMutation({
        mutationFn: async (id: number) => {
            await apiRequest("DELETE", `/api/admin/inventory/${id}`);
        },
        onMutate: async (id) => {
            await queryClient.cancelQueries({ queryKey: ["/api/admin/inventory"] });
            const previousProducts = queryClient.getQueryData<Product[]>(["/api/admin/inventory"]);

            if (previousProducts) {
                queryClient.setQueryData<Product[]>(["/api/admin/inventory"], (old) =>
                    old ? old.filter((p) => p.id !== id) : []
                );
            }

            return { previousProducts };
        },
        onError: (err, id, context) => {
            if (context?.previousProducts) {
                queryClient.setQueryData(["/api/admin/inventory"], context.previousProducts);
            }
            toast({ title: "Not deleted", description: serverMessage(err), variant: "destructive" });
        },
        onSettled: () => {
            queryClient.invalidateQueries({ queryKey: ["/api/admin/inventory"] });
        },
        onSuccess: () => {
            toast({ title: "Product deleted" });
        },
    });

    // Several at once: the same soft delete as one, in a single request.
    const bulkDeleteMutation = useMutation({
        mutationFn: async (ids: number[]) => {
            // apiRequest hands back the parsed reply.
            return (await apiRequest("POST", "/api/admin/inventory/bulk-delete", { ids })) as { deleted: number; ids: number[] };
        },
        onMutate: async (ids) => {
            await queryClient.cancelQueries({ queryKey: ["/api/admin/inventory"] });
            const previousProducts = queryClient.getQueryData<Product[]>(["/api/admin/inventory"]);
            queryClient.setQueryData<Product[]>(["/api/admin/inventory"], (old) => (old ?? []).filter(p => !ids.includes(p.id)));
            return { previousProducts };
        },
        onError: (err, _ids, context) => {
            if (context?.previousProducts) queryClient.setQueryData(["/api/admin/inventory"], context.previousProducts);
            toast({ title: "Not deleted", description: serverMessage(err), variant: "destructive" });
        },
        onSuccess: (r) => {
            setSelectedProducts([]);
            toast({ title: `${r.deleted} product${r.deleted === 1 ? '' : 's'} deleted` });
        },
        onSettled: () => queryClient.invalidateQueries({ queryKey: ["/api/admin/inventory"] }),
    });
    const selectedNames = (products ?? []).filter(p => selectedProducts.includes(p.id)).map(p => p.name);

    const importMutation = useMutation({
        mutationFn: async (file: File) => {
            const formData = new FormData();
            formData.append('file', file);
            const token = localStorage.getItem("adminToken");
            const res = await fetch("/api/admin/inventory/import", {
                method: "POST",
                headers: {
                    "Authorization": token ? `Bearer ${token}` : ""
                },
                body: formData
            });
            if (!res.ok) throw new Error((await res.json()).message);
            return await res.json();
        },
        onSuccess: (data) => {
            queryClient.invalidateQueries({ queryKey: ["/api/admin/inventory"] });
            setIsImportModalOpen(false);
            toast({ title: "Import successful", description: data.message });
        },
        onError: (error: any) => {
            toast({ title: "Import failed", description: error.message, variant: "destructive" });
        }
    });

    const handleEdit = (product: Product) => {
        setEditingProduct(product);
        setFormData({
            name: product.name,
            description: product.description || '',
            price: product.price != null ? String(product.price) : '',
            category: product.category,
            stock: product.stock != null ? String(product.stock) : '0',
            images: product.images ? product.images.join(', ') : '',
            mrp: product.mrp != null ? String(product.mrp) : '',
            hsnCode: product.hsnCode ?? '',
            gstPercent: product.gstPercent != null ? String(Number(product.gstPercent)) : '',
            countryOfOrigin: product.countryOfOrigin ?? 'India',
            manufacturer: product.manufacturer ?? '',
            netQuantity: product.netQuantity ?? '',
            returnWindowDays: String(product.returnWindowDays ?? 2),
            warrantyMonths: product.warrantyMonths != null ? String(product.warrantyMonths) : '',
            warrantyBy: product.warrantyBy ?? 'manufacturer',
            weightGrams: product.weightGrams != null ? String(product.weightGrams) : '',
            packageLengthCm: product.packageLengthCm != null ? String(product.packageLengthCm) : '',
            packageWidthCm: product.packageWidthCm != null ? String(product.packageWidthCm) : '',
            packageHeightCm: product.packageHeightCm != null ? String(product.packageHeightCm) : '',
        });
        setIsAddModalOpen(true);
    };

    return (
        <div className="flex-1 p-4 sm:p-6 xl:p-8 min-w-0 min-h-screen relative overflow-hidden bg-transparent">
            <div className="flex flex-col 2xl:flex-row w-full justify-between items-start 2xl:items-center mb-8 gap-4 relative z-10 stagger-enter">
                <div>
                    <h1 className="text-3xl font-bold text-transparent bg-clip-text bg-gradient-to-r from-white to-[hsl(210,20%,75%)] tracking-tight drop-shadow-[0_2px_10px_rgba(255,255,255,0.1)]">Inventory Management</h1>
                    <p className="text-[hsl(215,20%,65%)] font-medium tracking-wide mt-1">Manage products, stock, and categories.</p>
                </div>
                <div className="flex flex-wrap gap-2">
                    <Button
                        variant="outline"
                        onClick={handleExportSelected}
                        disabled={selectedProducts.length === 0}
                        className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.1)] text-white hover:bg-[rgba(255,255,255,0.08)]"
                    >
                        <span className="material-icons text-sm mr-2">download</span>
                        Export Selected ({selectedProducts.length})
                    </Button>
                    <AlertDialog>
                        <AlertDialogTrigger asChild>
                            <Button
                                variant="outline"
                                disabled={selectedProducts.length === 0 || bulkDeleteMutation.isPending}
                                className="bg-[hsla(347,77%,50%,0.08)] border-[hsla(347,77%,50%,0.35)] text-[hsl(347,77%,68%)] hover:bg-[hsla(347,77%,50%,0.16)] hover:text-[hsl(347,77%,75%)]"
                            >
                                <span className="material-icons text-sm mr-2">delete</span>
                                {bulkDeleteMutation.isPending ? 'Deleting…' : `Delete Selected (${selectedProducts.length})`}
                            </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent className="glass-panel border-[rgba(255,255,255,0.1)]">
                            <AlertDialogHeader>
                                <AlertDialogTitle className="text-white">Delete {selectedNames.length} product{selectedNames.length === 1 ? '' : 's'}?</AlertDialogTitle>
                                <AlertDialogDescription asChild>
                                    <div className="text-[hsl(215,20%,65%)] space-y-2">
                                        <ul className="list-disc pl-5 text-[hsl(210,20%,85%)] max-h-40 overflow-y-auto custom-scrollbar">
                                            {selectedNames.slice(0, 8).map((n, i) => <li key={i} className="truncate">{n}</li>)}
                                        </ul>
                                        {selectedNames.length > 8 && <p>…and {selectedNames.length - 8} more.</p>}
                                        <p>They are removed from inventory and the Shop. Orders already placed are not affected.</p>
                                    </div>
                                </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.1)] text-white hover:bg-[rgba(255,255,255,0.08)]">Cancel</AlertDialogCancel>
                                <AlertDialogAction className="bg-[hsl(347,77%,50%)] hover:bg-[hsl(347,77%,45%)] text-white" onClick={() => bulkDeleteMutation.mutate(selectedProducts.filter(id => (products ?? []).some(p => p.id === id)))}>
                                    Delete {selectedNames.length}
                                </AlertDialogAction>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                    <Button variant="outline" onClick={() => setIsImportModalOpen(true)} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.1)] text-white hover:bg-[rgba(255,255,255,0.08)]">
                        <span className="material-icons text-sm mr-2">upload_file</span>
                        Import/Export
                    </Button>
                    <Button
                        className="bg-[hsl(217,91%,60%)] hover:bg-[hsl(217,91%,55%)] text-white shadow-[0_4px_15px_hsla(217,91%,60%,0.4)] transition-all active:scale-95"
                        onClick={() => {
                            setEditingProduct(null);
                            setFormData({ ...BLANK_FORM });
                            setIsAddModalOpen(true);
                        }}
                    >
                        <span className="material-icons text-sm mr-2">add</span>
                        Add Product
                    </Button>
                </div>
            </div>

            <Card className="glass-card border-[rgba(255,255,255,0.08)] mb-6 relative z-10 stagger-enter">
                <CardContent className="p-4">
                    <DataToolbar
                        query={table}
                        searchPlaceholder="Product name, SKU, brand…"
                        showDateRange={false}
                        filters={[{
                            key: "category",
                            label: "All Categories",
                            options: CATEGORIES.map((c) => ({ value: c, label: c })),
                        }]}
                    />
                </CardContent>
            </Card>
            <Card className="glass-card border-[rgba(255,255,255,0.08)] relative z-10 stagger-enter">
                <CardContent className="p-0">
                    <div className="overflow-x-auto custom-scrollbar">
                        <table className="w-full glass-table">
                            <thead>
                                <tr className="text-left border-b border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]">
                                    <th className="p-4 text-xs font-medium text-[hsl(215,20%,65%)] uppercase tracking-wider w-[50px]">
                                    <Checkbox
                                        checked={filteredProducts && filteredProducts.length > 0 && selectedProducts.length === filteredProducts.length}
                                        onCheckedChange={(checked) => handleSelectAll(checked as boolean)}
                                        className="border-[rgba(255,255,255,0.2)] data-[state=checked]:bg-[hsl(217,91%,60%)]"
                                    />
                                </th>
                                <th className="p-4 text-xs font-medium text-[hsl(215,20%,65%)] uppercase tracking-wider">Image</th>
                                <th className="p-4 text-xs font-medium text-[hsl(215,20%,65%)] uppercase tracking-wider">Name</th>
                                <th className="p-4 text-xs font-medium text-[hsl(215,20%,65%)] uppercase tracking-wider">Category</th>
                                <th className="p-4 text-xs font-medium text-[hsl(215,20%,65%)] uppercase tracking-wider">Price</th>
                                <th className="p-4 text-xs font-medium text-[hsl(215,20%,65%)] uppercase tracking-wider">Stock</th>
                                <th className="p-4 text-xs font-medium text-[hsl(215,20%,65%)] uppercase tracking-wider text-right">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredProducts?.map((product) => (
                                <tr key={product.id} className="border-b border-[rgba(255,255,255,0.04)] transition-colors hover:bg-[rgba(255,255,255,0.03)] group">
                                    <td className="p-4">
                                        <Checkbox
                                            checked={selectedProducts.includes(product.id)}
                                            onCheckedChange={(checked) => handleSelectOne(product.id, checked as boolean)}
                                            className="border-[rgba(255,255,255,0.2)] data-[state=checked]:bg-[hsl(217,91%,60%)]"
                                        />
                                    </td>
                                    <td className="p-4">
                                        {product.images?.[0] ? (
                                            <img src={product.images[0]} alt={product.name} className="w-12 h-12 object-cover rounded-lg border border-[rgba(255,255,255,0.1)] shadow-sm" />
                                        ) : (
                                            <div className="w-12 h-12 bg-[rgba(255,255,255,0.05)] rounded-lg flex items-center justify-center text-[hsl(215,20%,50%)] border border-[rgba(255,255,255,0.05)]">
                                                <span className="material-icons text-sm">image</span>
                                            </div>
                                        )}
                                    </td>
                                    <td className="p-4 font-medium text-[hsl(210,20%,90%)]">{product.name}</td>
                                    <td className="p-4"><Badge variant="outline" className="border-[rgba(255,255,255,0.1)] text-[hsl(215,20%,70%)] bg-[rgba(255,255,255,0.02)]">{product.category}</Badge></td>
                                    <td className="p-4 font-mono text-[hsl(210,20%,80%)]">₹{product.price}</td>
                                    <td className="p-4">
                                        <Badge variant={product.stock < 5 ? "destructive" : "secondary"} className={product.stock < 5 ? "bg-[hsla(347,77%,50%,0.15)] text-[hsl(347,77%,60%)] border-[hsla(347,77%,50%,0.3)] border shadow-sm backdrop-blur-sm" : "bg-[hsla(217,91%,60%,0.15)] text-[hsl(217,91%,70%)] border-[hsla(217,91%,60%,0.3)] border shadow-sm backdrop-blur-sm"}>
                                            {product.stock}
                                        </Badge>
                                    </td>
                                    <td className="p-4"><div className="flex gap-2 justify-end">
                                        <Button variant="ghost" size="sm" onClick={() => handleEdit(product)} className="text-[hsl(215,20%,70%)] hover:text-white hover:bg-[rgba(255,255,255,0.05)]">Edit</Button>
                                        <AlertDialog>
                                            <AlertDialogTrigger asChild>
                                                <Button variant="ghost" size="sm" className="text-[hsl(347,77%,60%)] hover:text-[hsl(347,77%,70%)] hover:bg-[hsla(347,77%,50%,0.1)] transition-colors">Delete</Button>
                                            </AlertDialogTrigger>
                                            <AlertDialogContent className="glass-panel border-[rgba(255,255,255,0.1)]">
                                                <AlertDialogHeader>
                                                    <AlertDialogTitle className="text-white">Delete {product.name}?</AlertDialogTitle>
                                                    <AlertDialogDescription className="text-[hsl(215,20%,65%)]">This will remove the product from inventory.</AlertDialogDescription>
                                                </AlertDialogHeader>
                                                <AlertDialogFooter>
                                                    <AlertDialogCancel className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.1)] text-white hover:bg-[rgba(255,255,255,0.08)]">Cancel</AlertDialogCancel>
                                                    <AlertDialogAction className="bg-[hsl(347,77%,50%)] hover:bg-[hsl(347,77%,45%)] text-white" onClick={() => deleteProductMutation.mutate(product.id)}>Delete</AlertDialogAction>
                                                </AlertDialogFooter>
                                            </AlertDialogContent>
                                        </AlertDialog>
                                    </div></td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    </div>
                    <DataPagination query={table} pagination={pagination} rowCount={filteredProducts.length} />
                </CardContent>
            </Card>

            {/* Add/Edit Modal */}
            <Dialog open={isAddModalOpen} onOpenChange={setIsAddModalOpen}>
                <DialogContent className="max-w-2xl glass-panel border-[rgba(255,255,255,0.1)] overflow-y-auto max-h-[85vh] custom-scrollbar">
                    <DialogHeader>
                        <DialogTitle className="text-xl text-white">{editingProduct ? 'Edit Product' : 'Add New Product'}</DialogTitle>
                    </DialogHeader>
                    <div className="grid gap-4 py-4">
                        <div className="grid grid-cols-2 gap-4">
                            <div>
                                <Label className="text-[hsl(215,20%,75%)]">Name</Label>
                                <Input value={formData.name} onChange={e => setFormData({ ...formData, name: e.target.value })} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white focus:bg-[rgba(255,255,255,0.05)] focus:ring-[hsla(217,91%,60%,0.3)] transition-all" />
                            </div>
                            <div>
                                <Label className="text-[hsl(215,20%,75%)]">Category</Label>
                                <Select value={formData.category} onValueChange={val => setFormData({ ...formData, category: val })}>
                                    <SelectTrigger className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white focus:ring-[hsla(217,91%,60%,0.3)]"><SelectValue /></SelectTrigger>
                                    <SelectContent className="glass-panel border-[rgba(255,255,255,0.1)]">
                                        {(CATEGORIES.includes(formData.category) || !formData.category ? CATEGORIES : [formData.category, ...CATEGORIES]).map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                        <div className="grid grid-cols-2 gap-4">
                            <div>
                                <Label className="text-[hsl(215,20%,75%)]">Price (₹)</Label>
                                <Input type="number" value={formData.price} onChange={e => setFormData({ ...formData, price: e.target.value })} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white focus:bg-[rgba(255,255,255,0.05)] focus:ring-[hsla(217,91%,60%,0.3)] transition-all" />
                            </div>
                            <div>
                                <Label className="text-[hsl(215,20%,75%)]">Stock</Label>
                                <Input type="number" value={formData.stock} onChange={e => setFormData({ ...formData, stock: e.target.value })} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white focus:bg-[rgba(255,255,255,0.05)] focus:ring-[hsla(217,91%,60%,0.3)] transition-all" />
                            </div>
                        </div>
                        <div className="rounded-xl border border-[rgba(255,255,255,0.08)] p-4 grid gap-4">
                            <div>
                                <p className="text-sm font-medium text-white">Shop and invoice details</p>
                                <p className="text-xs text-[hsl(215,20%,60%)]">The Shop lists a product only when it has an HSN code and a GST rate (needed for a valid tax invoice). The price includes GST and cannot be above the MRP.</p>
                            </div>
                            <div className="grid grid-cols-3 gap-4">
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">MRP (₹)</Label>
                                    <Input type="number" value={formData.mrp} onChange={e => setFormData({ ...formData, mrp: e.target.value })} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
                                </div>
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">HSN code</Label>
                                    <Input value={formData.hsnCode} onChange={e => setFormData({ ...formData, hsnCode: e.target.value.replace(/\D/g, '').slice(0, 8) })} placeholder="8471" className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
                                </div>
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">GST rate</Label>
                                    <Select value={formData.gstPercent} onValueChange={val => setFormData({ ...formData, gstPercent: val })}>
                                        <SelectTrigger className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white"><SelectValue placeholder="Choose" /></SelectTrigger>
                                        <SelectContent className="glass-panel border-[rgba(255,255,255,0.1)]">
                                            {GST_RATES.map(r => <SelectItem key={r} value={String(r)}>{r}%</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                    {formData.gstPercent !== '' && !GST_RATES.includes(Number(formData.gstPercent)) && (
                                        <p className="mt-1 text-xs text-[hsl(38,92%,60%)]">Was {Number(formData.gstPercent)}% — GST no longer has this rate. Choose the new one before saving.</p>
                                    )}
                                </div>
                            </div>
                            <div className="grid grid-cols-3 gap-4">
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">Country of origin</Label>
                                    <Input value={formData.countryOfOrigin} onChange={e => setFormData({ ...formData, countryOfOrigin: e.target.value })} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
                                </div>
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">Manufacturer / packer</Label>
                                    <Input value={formData.manufacturer} onChange={e => setFormData({ ...formData, manufacturer: e.target.value })} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
                                </div>
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">Net quantity</Label>
                                    <Input value={formData.netQuantity} onChange={e => setFormData({ ...formData, netQuantity: e.target.value })} placeholder="500 g, 1 unit" className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
                                </div>
                            </div>
                            <div className="grid grid-cols-4 gap-4">
                                {([['weightGrams', 'Packed weight (g)', '800'], ['packageLengthCm', 'Box length (cm)', '30'], ['packageWidthCm', 'Width (cm)', '20'], ['packageHeightCm', 'Height (cm)', '10']] as const).map(([k, label, ph]) => (
                                    <div key={k}>
                                        <Label className="text-[hsl(215,20%,75%)]">{label}</Label>
                                        <Input inputMode="numeric" value={(formData as any)[k]} onChange={e => setFormData({ ...formData, [k]: e.target.value.replace(/\D/g, '') })} placeholder={ph} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
                                    </div>
                                ))}
                                <p className="col-span-4 -mt-2 text-xs text-[hsl(215,20%,55%)]">As packed for posting. India Post prices by weight and box size; the booking form fills these in.</p>
                            </div>
                            <div className="grid grid-cols-3 gap-4">
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">Returns</Label>
                                    <Select value={formData.returnWindowDays} onValueChange={val => setFormData({ ...formData, returnWindowDays: val })}>
                                        <SelectTrigger className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white"><SelectValue /></SelectTrigger>
                                        <SelectContent className="glass-panel border-[rgba(255,255,255,0.1)]">
                                            <SelectItem value="0">Not returnable</SelectItem>
                                            <SelectItem value="1">1 day after delivery</SelectItem>
                                            <SelectItem value="2">2 days after delivery</SelectItem>
                                            {!['0', '1', '2'].includes(formData.returnWindowDays) && <SelectItem value={formData.returnWindowDays}>{formData.returnWindowDays} days after delivery</SelectItem>}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">Warranty (months)</Label>
                                    <Input type="number" value={formData.warrantyMonths} onChange={e => setFormData({ ...formData, warrantyMonths: e.target.value })} placeholder="None" className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white" />
                                </div>
                                <div>
                                    <Label className="text-[hsl(215,20%,75%)]">Warranty by</Label>
                                    <Select value={formData.warrantyBy} onValueChange={val => setFormData({ ...formData, warrantyBy: val })}>
                                        <SelectTrigger className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white"><SelectValue /></SelectTrigger>
                                        <SelectContent className="glass-panel border-[rgba(255,255,255,0.1)]">
                                            <SelectItem value="manufacturer">Manufacturer</SelectItem>
                                            <SelectItem value="seller">UniteFix</SelectItem>
                                            <SelectItem value="none">None</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            </div>
                        </div>
                        <div>
                            <Label className="text-[hsl(215,20%,75%)]">Description</Label>
                            <Textarea value={formData.description} onChange={e => setFormData({ ...formData, description: e.target.value })} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white focus:bg-[rgba(255,255,255,0.05)] focus:ring-[hsla(217,91%,60%,0.3)] transition-all min-h-[80px]" />
                        </div>
                        <div>
                            <Label className="text-[hsl(215,20%,75%)]">Image URLs (comma separated)</Label>
                            <Input value={formData.images} onChange={e => setFormData({ ...formData, images: e.target.value })} placeholder="https://..., https://..." className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white placeholder:text-[hsl(215,20%,40%)] focus:bg-[rgba(255,255,255,0.05)] focus:ring-[hsla(217,91%,60%,0.3)] transition-all" />
                        </div>
                    </div>
                    <div className="flex justify-end gap-2 pt-2">
                        <Button variant="outline" onClick={() => setIsAddModalOpen(false)} className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.1)] text-white hover:bg-[rgba(255,255,255,0.08)]">Cancel</Button>
                        <Button onClick={() => saveProductMutation.mutate(formData)} disabled={saveProductMutation.isPending} className="bg-[hsl(217,91%,60%)] hover:bg-[hsl(217,91%,55%)] text-white shadow-[0_4px_15px_hsla(217,91%,60%,0.4)] transition-all active:scale-95">
                            {saveProductMutation.isPending ? 'Saving...' : 'Save Product'}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>

            {/* Import Modal */}
            <Dialog open={isImportModalOpen} onOpenChange={setIsImportModalOpen}>
                <DialogContent className="glass-panel border-[rgba(255,255,255,0.1)] overflow-y-auto max-h-[85vh] custom-scrollbar">
                    <DialogHeader>
                        <DialogTitle className="text-xl text-white">Bulk Import / Export</DialogTitle>
                    </DialogHeader>
                    <div className="grid gap-6 py-4">
                        <div className="space-y-2">
                            <h4 className="font-medium text-[hsl(210,20%,90%)]">1. Download Template</h4>
                            <p className="text-sm text-[hsl(215,20%,65%)]">Download the Excel template to key in your products.</p>
                            <Button variant="outline" className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.1)] text-white hover:bg-[rgba(255,255,255,0.08)]" onClick={async () => {
                                try {
                                    const token = localStorage.getItem("adminToken");
                                    const res = await fetch("/api/admin/inventory/template", {
                                        headers: {
                                            "Authorization": token ? `Bearer ${token}` : ""
                                        }
                                    });

                                    if (!res.ok) throw new Error("Failed to download");

                                    const blob = await res.blob();
                                    const url = window.URL.createObjectURL(blob);
                                    const a = document.createElement('a');
                                    a.href = url;
                                    a.download = "inventory_template.xlsx";
                                    document.body.appendChild(a);
                                    a.click();
                                    window.URL.revokeObjectURL(url);
                                    document.body.removeChild(a);
                                } catch (error) {
                                    toast({
                                        title: "Download failed",
                                        description: "Could not download the template. Please try again.",
                                        variant: "destructive"
                                    });
                                }
                            }}>
                                <span className="material-icons text-sm mr-2">download</span>
                                Download Template
                            </Button>
                        </div>
                        <div className="space-y-2">
                            <h4 className="font-medium text-[hsl(210,20%,90%)]">2. Upload Filled Template</h4>
                            <p className="text-sm text-[hsl(215,20%,65%)]">Upload the filled Excel file to import products.</p>
                            <div className="flex gap-2">
                                <Input type="file" ref={fileInputRef} accept=".xlsx, .xls" className="bg-[rgba(255,255,255,0.03)] border-[rgba(255,255,255,0.08)] text-white file:text-white file:border-0 file:bg-[rgba(255,255,255,0.05)] file:mr-4 file:px-4 file:py-2 file:rounded-md cursor-pointer focus:bg-[rgba(255,255,255,0.05)] focus:ring-[hsla(217,91%,60%,0.3)] transition-all" />
                                <Button className="bg-[hsl(217,91%,60%)] hover:bg-[hsl(217,91%,55%)] text-white shadow-[0_4px_15px_hsla(217,91%,60%,0.4)] transition-all active:scale-95" onClick={() => {
                                    const file = fileInputRef.current?.files?.[0];
                                    if (file) importMutation.mutate(file);
                                }} disabled={importMutation.isPending}>
                                    {importMutation.isPending ? "Importing..." : "Import"}
                                </Button>
                            </div>
                        </div>
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    );
}
