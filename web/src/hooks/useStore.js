import { create } from 'zustand';
import { supabase } from '../lib/supabase';
import { productService } from '../services/productService';
import { variantService } from '../services/variantService';
import { cartService } from '../services/cartService';
import { authService } from '../services/authService';
import { orderService } from '../services/orderService';
import { topbarService } from '../services/topbarService';

/** Strip currency symbols & commas so */
const parsePrice = (v) => {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/[₹,\s]/g, ''));
  return isNaN(n) ? 0 : n;
};

const getOriginalImageUrl = (url) => {
  if (!url || typeof url !== 'string') return url;
  let clean = url.replace('/storage/v1/render/image/public/', '/storage/v1/object/public/');
  if (clean.includes('?')) {
    const [baseUrl, query] = clean.split('?');
    const params = new URLSearchParams(query);
    params.delete('width');
    params.delete('height');
    params.delete('resize');
    params.delete('quality');
    params.delete('format');
    const remaining = params.toString();
    clean = remaining ? `${baseUrl}?${remaining}` : baseUrl;
  }
  return clean;
};

// ── Product Detail Cache (localStorage, 1-year TTL) ─────────────────────────
const PD_CACHE_KEY = 'anika_pd_cache';
const PD_CACHE_TTL = 365 * 24 * 60 * 60 * 1000; // 1 year in ms

/** Load image-only entries from localStorage (price/stock never persisted) */
const loadPdCache = () => {
  try {
    const raw = localStorage.getItem(PD_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    const now = Date.now();
    const valid = {};
    Object.entries(parsed).forEach(([id, entry]) => {
      if (entry.cachedAt && (now - entry.cachedAt) < PD_CACHE_TTL) {
        // Only restore images — price/stock are re-fetched fresh on every refresh
        valid[id] = { cachedAt: entry.cachedAt, updatedAt: entry.updatedAt, images: entry.images || [] };
      }
    });
    return valid;
  } catch {
    return {};
  }
};

/** Persist only image data to localStorage (price/stock intentionally excluded) */
const savePdCache = (cache) => {
  try {
    const imgOnly = {};
    Object.entries(cache).forEach(([id, entry]) => {
      imgOnly[id] = { cachedAt: entry.cachedAt, updatedAt: entry.updatedAt, images: entry.images || [] };
    });
    localStorage.setItem(PD_CACHE_KEY, JSON.stringify(imgOnly));
  } catch (e) {
    console.warn('Product detail cache write failed (localStorage full?):', e);
  }
};

/** Remove one product entry from localStorage cache */
const evictPdEntry = (productId) => {
  try {
    const raw = localStorage.getItem(PD_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    delete parsed[productId];
    localStorage.setItem(PD_CACHE_KEY, JSON.stringify(parsed));
  } catch { /* ignore */ }
};

export const useStore = create((set, get) => ({
  // --- Authentication State ---
  session: null,
  user: null,
  sessionLoading: true,

  // --- Admin ---
  isAdmin: false,
  adminChecked: false,

  // --- Addresses ---
  addresses: [],
  loadingAddresses: false,
  addressesFetchedFor: null,

  // --- Catalog Caching ---
  categories: [],
  products: {}, // { categoryName: [products] }
  productDetails: loadPdCache(), // { productId: { cachedAt, images, base, variants } } — persisted 1 year
  loadingCategories: false,
  loadingProducts: false,

  // --- Cart ---
  cartItems: [],
  loadingCart: false,

  // --- Orders ---
  orders: [],
  loadingOrders: false,
  ordersFetchedFor: null,

  // --- Selected Product ---
  selectedProduct: (() => {
    const saved = localStorage.getItem('anika_selected_product');
    try {
      return saved ? productService.normalizeProductCare(JSON.parse(saved)) : null;
    } catch {
      return null;
    }
  })(),

  // --- Selected Admin Order ---
  selectedAdminOrder: (() => {
    const saved = localStorage.getItem('anika_selected_admin_order');
    try {
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  })(),

  // --- Selected Admin Customer ---
  selectedAdminCustomer: (() => {
    const saved = localStorage.getItem('anika_selected_admin_customer');
    try {
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  })(),

  // --- TopBar Announcement ---
  topbarData: null,
  loadingTopbar: false,

  // --- Actions ---

  // Initialize Auth & Session
  initAuth: async () => {
    try {
      const session = await authService.getSession();
      if (session) {
        set({ session, user: session.user });
        await get().syncCart(session.user.id);
        await get().checkAdminStatus(session.user.id);
        await get().syncProfileFromMetadata(session.user);
      } else {
        // Load guest cart from localStorage
        const localCart = localStorage.getItem('anika_guest_cart');
        set({
          cartItems: localCart ? JSON.parse(localCart) : []
        });
      }
    } catch (err) {
      console.error('Failed to initialize auth in store:', err);
    } finally {
      set({ sessionLoading: false });
    }

    // Subscribe to auth state changes.
    // Keep this callback synchronous: awaiting Supabase calls inside it deadlocks the auth lock
    // (e.g. on token refresh), after which every query hangs until a page refresh.
    // Supabase work is deferred with setTimeout so it runs after the callback returns.
    supabase.auth.onAuthStateChange((event, session) => {
      // console.log('Auth event in Zustand store:', event, session?.user?.id);
      if (session) {
        const currentUser = get().user;
        if (!currentUser || currentUser.id !== session.user.id) {
          // New sign-in (or first load) — set user and sync guest cart
          set({ session, user: session.user });
          setTimeout(async () => {
            await get().syncCart(session.user.id);
            await get().checkAdminStatus(session.user.id);
          }, 0);
        } else {
          // Same user, but metadata may have changed (e.g. profile edit) — keep it fresh
          set({ session, user: session.user });
          setTimeout(() => get().checkAdminStatus(session.user.id), 0);
        }
      } else {
        // Sign out / Clear session
        set({
          session: null,
          user: null,
          isAdmin: false,
          adminChecked: false,
          cartItems: [],
          orders: [],
          ordersFetchedFor: null,
          addresses: [],
          addressesFetchedFor: null
        });
        localStorage.removeItem('anika_guest_cart');
      }
    });

    // Validate product image cache on refresh (price is always fresh)
    get().validateProductImageCache();
  },


  checkAdminStatus: async (userId) => {
    if (!userId) {
      set({ isAdmin: false, adminChecked: true });
      return false;
    }
    try {
      const data = await authService.checkAdminUser(userId);
      const isAdmin = (data?.role || "").toString().trim().toLowerCase() === "admin";
      set({ isAdmin, adminChecked: true });
      return isAdmin;
    } catch (err) {
      console.error('Admin check error:', err?.message || err);
      set({ isAdmin: false, adminChecked: true });
      return false;
    }
  },



  // Caching Addresses
  fetchAddresses: async (userId, { force = false } = {}) => {
    if (!userId) return [];
    const { addressesFetchedFor, addresses } = get();
    if (!force && addressesFetchedFor === userId) return addresses;

    set({ loadingAddresses: true });
    try {
      const data = await orderService.getAddresses(userId);
      set({ addresses: data || [], loadingAddresses: false, addressesFetchedFor: userId });
      return data || [];
    } catch (err) {
      console.error('Error fetching addresses in store:', err);
      set({ loadingAddresses: false });
      return [];
    }
  },

  // Caching TopBar Announcement
  fetchTopBar: async (force = false) => {
    if (!force && get().topbarData !== null) return get().topbarData;
    set({ loadingTopbar: true });
    try {
      const data = await topbarService.getTopBar();
      set({ topbarData: data, loadingTopbar: false });
      return data;
    } catch (err) {
      console.error('Error fetching topbar in store:', err);
      set({ loadingTopbar: false });
      return null;
    }
  },
  setTopBarData: (data) => set({ topbarData: data }),

  // Caching Categories
  fetchCategories: async (force = false) => {
    if (!force && get().categories.length > 0) return get().categories;
    set({ loadingCategories: true });
    try {
      const data = await productService.getCategories();
      set({ categories: data || [], loadingCategories: false });
      return data;
    } catch (err) {
      console.error('Error fetching categories in store:', err);
      set({ loadingCategories: false });
      return [];
    }
  },

  // Caching Products by Category
  fetchProductsByCategory: async (categoryName) => {
    if (get().products[categoryName]) return get().products[categoryName];
    set({ loadingProducts: true });
    try {
      const productsData = await productService.getProductsByCategoryName(categoryName);
      const mapped = (productsData || []).map(p => {
        const variants = p.product_variants || [];
        const hasVariants = !!p.has_variants && variants.length > 0;

        const sellingPrice = hasVariants
          ? Math.min(...variants.map(v => Number(v.price) || Infinity).filter(isFinite))
          : (Number(p.price) || 0);

        const mrp = hasVariants
          ? Math.max(...variants.map(v => Number(v.compare_price) || 0))
          : (Number(p.compare_price) || 0);

        const totalStock = hasVariants
          ? variants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0)
          : (Number(p.stock) || 0);

        const firstVariantImage = hasVariants
          ? variants.find(v => v.images?.length > 0)?.images?.[0]
          : null;

        const variantSizes = variants.map(v => v.size).filter(Boolean);
        let baseSizes = [];
        if (Array.isArray(p.sizes)) {
          baseSizes = p.sizes;
        } else if (typeof p.sizes === 'string' && p.sizes.trim()) {
          try {
            const parsed = JSON.parse(p.sizes);
            if (Array.isArray(parsed)) baseSizes = parsed;
            else baseSizes = [p.sizes];
          } catch {
            baseSizes = p.sizes.split(',').map(s => s.trim()).filter(Boolean);
          }
        }
        const combinedSizes = Array.from(new Set([...baseSizes, ...variantSizes].map(s => String(s).trim()).filter(Boolean)));

        const variantColors = variants.map(v => v.color).filter(Boolean);
        let baseColors = Array.isArray(p.colors) ? p.colors : [];
        if (typeof p.colors === 'string' && p.colors.trim()) {
          try {
            const parsed = JSON.parse(p.colors);
            if (Array.isArray(parsed)) baseColors = parsed;
            else baseColors = [p.colors];
          } catch {
            baseColors = p.colors.split(',').map(s => s.trim()).filter(Boolean);
          }
        }
        const rawColors = [...baseColors, ...variantColors]
          .map(c => (typeof c === 'string' ? c.trim() : ''))
          .filter(Boolean);
        const seenColors = new Set();
        const combinedColors = [];
        rawColors.forEach(c => {
          const key = c.toLowerCase();
          if (!seenColors.has(key)) {
            seenColors.add(key);
            combinedColors.push(c);
          }
        });

        const categoryNameResolved = p.category || p.categories?.name || (categoryName.toLowerCase() !== 'all products' && categoryName.toLowerCase() !== 'all' ? categoryName : '');
        const mat = (p.material || p.fabric || '').trim();

        return {
          id: p.product_id || p.id,
          productId: p.product_id || p.id,
          img: getOriginalImageUrl(firstVariantImage || p.image_url || (p.images && p.images[0]) || '/src/assets/cart/bangle1.webp'),
          images: Array.isArray(p.images) && p.images.length > 0 ? p.images : (p.image_url ? [p.image_url] : []),
          name: p.name,
          desc: p.description,
          description: p.description,
          care_instructions: p.care_instructions || '',
          price: sellingPrice,
          compare_price: mrp,
          sizes: combinedSizes,
          colors: combinedColors,
          product_variants: variants,
          material: mat,
          fabric: mat,
          category: categoryNameResolved,
          category_id: p.category_id || null,
          subcategory: p.subcategory || p.subcategories?.name || null,
          subcategory_id: p.subcategory_id || null,
          stock: totalStock > 0 ? 'in-stock' : 'out-of-stock',
          has_variants: hasVariants,
        };
      });
      set(state => ({
        products: {
          ...state.products,
          [categoryName]: mapped
        },
        loadingProducts: false
      }));
      return mapped;
    } catch (err) {
      console.error(`Error fetching products for category ${categoryName}:`, err);
      set({ loadingProducts: false });
      return [];
    }
  },

  // Caching Individual Product Details (images + price + variants)
  // Images: served from Zustand session cache (populated from localStorage on load)
  // Price/stock/variants: ALWAYS fetched fresh from DB on first access per session
  fetchProductDetails: async (productId, { force = false } = {}) => {
    if (!productId) return null;
    const cached = get().productDetails[productId];

    // Full session cache hit (images + base both present) — return immediately
    if (!force && cached?.base) return cached;

    try {
      // Price/stock always fetched fresh; updated_at tells us whether cached images are stale
      const { data: baseData, error: baseError } = await supabase
        .from('products')
        .select('price, compare_price, sku, stock, stock_alert, sizes, colors, has_variants, updated_at')
        .eq('product_id', productId)
        .single();
      if (baseError) throw baseError;

      // Reuse cached images (from localStorage) unless the product was edited since they were cached
      let images = cached?.images || [];
      const imagesFresh = images.length > 0 && cached.updatedAt === baseData?.updated_at;
      if (!imagesFresh) {
        const { data: imgData, error: imgError } = await supabase
          .from('products')
          .select('images, image_url')
          .eq('product_id', productId)
          .single();
        if (imgError) throw imgError;
        images = Array.isArray(imgData?.images) && imgData.images.length > 0
          ? imgData.images
          : (imgData?.image_url ? [imgData.image_url] : []);
      }

      let variantRows = [];
      if (baseData?.has_variants) {
        try {
          variantRows = await variantService.getVariantsByProductId(productId);
        } catch (err) {
          console.error('Failed to load variants in store:', err);
        }
      }

      const details = { cachedAt: Date.now(), updatedAt: baseData?.updated_at, images, base: baseData, variants: variantRows };
      const updatedCache = { ...get().productDetails, [productId]: details };
      set({ productDetails: updatedCache });
      savePdCache(updatedCache); // persists images only (price excluded by savePdCache)
      return details;
    } catch (err) {
      console.error(`Error fetching product details for ${productId}:`, err);
      return null;
    }
  },

  // On refresh: productDetails loaded from localStorage has images only.
  // base (price/stock) and variants will be null/missing → triggers DB fetch.
  // This ensures price/stock is ALWAYS fresh on every page refresh,
  // while images are served from localStorage cache (1-year TTL).
  validateProductImageCache: () => {
    const cache = get().productDetails;
    const now = Date.now();
    let changed = false;
    const updatedCache = { ...cache };
    Object.entries(cache).forEach(([id, entry]) => {
      if (!entry.cachedAt || (now - entry.cachedAt) >= PD_CACHE_TTL) {
        delete updatedCache[id];
        evictPdEntry(id);
        changed = true;
      }
    });
    if (changed) set({ productDetails: updatedCache });
  },

  // After an admin edit/create: drop cached details and category lists so the next view refetches fresh data
  invalidateProductDetails: (productId) => {
    const updatedCache = { ...get().productDetails };
    if (productId) {
      delete updatedCache[productId];
      evictPdEntry(productId);
    }
    const currSelected = get().selectedProduct;
    const isSameSelected =
      productId &&
      currSelected &&
      String(currSelected.productId || currSelected.product_id || currSelected.id) === String(productId);
    if (isSameSelected) {
      localStorage.removeItem('anika_selected_product');
    }
    set({
      productDetails: updatedCache,
      products: {},
      ...(isSameSelected ? { selectedProduct: null } : {}),
    });
  },

  // Caching Orders
  fetchOrders: async (userId, { force = false } = {}) => {
    if (!userId) return [];
    const { ordersFetchedFor, orders } = get();
    if (!force && ordersFetchedFor === userId) return orders;

    set({ loadingOrders: true });
    try {
      const data = await orderService.getOrders(userId);
      set({ orders: data || [], loadingOrders: false, ordersFetchedFor: userId });
      return data || [];
    } catch (err) {
      console.error('Error fetching orders in store:', err);
      set({ loadingOrders: false });
      return [];
    }
  },

  // --- Selected Product Actions ---
  setSelectedProduct: (product) => {
    const normalized = product ? productService.normalizeProductCare(product) : product;
    set({ selectedProduct: normalized });
    if (normalized) {
      localStorage.setItem('anika_selected_product', JSON.stringify(normalized));
    } else {
      localStorage.removeItem('anika_selected_product');
    }
  },

  setSelectedAdminOrder: (orderOrFn) => {
    const nextOrder = typeof orderOrFn === 'function' ? orderOrFn(get().selectedAdminOrder) : orderOrFn;
    set({ selectedAdminOrder: nextOrder });
    if (nextOrder) {
      localStorage.setItem('anika_selected_admin_order', JSON.stringify(nextOrder));
    } else {
      localStorage.removeItem('anika_selected_admin_order');
    }
  },

  setSelectedAdminCustomer: (customerOrFn) => {
    const nextCustomer = typeof customerOrFn === 'function' ? customerOrFn(get().selectedAdminCustomer) : customerOrFn;
    set({ selectedAdminCustomer: nextCustomer });
    if (nextCustomer) {
      localStorage.setItem('anika_selected_admin_customer', JSON.stringify(nextCustomer));
    } else {
      localStorage.removeItem('anika_selected_admin_customer');
    }
  },

  // --- Cart Actions ---
  addToCart: async (product, qty = 1, size = null, color = null) => {
    const user = get().user;
    // Normalize size/color: DB stores '' for null, so normalize here for consistent comparison
    const normSize = size || '';
    const normColor = color || '';
    const itemStock = product.stock != null && !isNaN(parseInt(product.stock, 10))
      ? Math.max(0, parseInt(product.stock, 10))
      : (product.stockCount != null && !isNaN(parseInt(product.stockCount, 10))
          ? Math.max(0, parseInt(product.stockCount, 10))
          : null);

    if (user) {
      set({ loadingCart: true });
      try {
        const existingItem = get().cartItems.find(
          item => item.productId === (product.productId || product.id) &&
            (item.size || '') === normSize &&
            (item.color || '') === normColor
        );

        if (existingItem) {
          const maxStock = existingItem.stock != null ? existingItem.stock : itemStock;
          const desiredQty = existingItem.qty + qty;
          const newQty = maxStock != null && maxStock > 0 ? Math.min(desiredQty, maxStock) : desiredQty;
          await cartService.updateCartItemQty(existingItem.id, newQty);
        } else {
          const initialQty = itemStock != null && itemStock > 0 ? Math.min(qty, itemStock) : qty;
          await cartService.addCartItem(user.id, product.productId || product.id, initialQty, normSize, normColor);
        }

        const updatedItems = await cartService.getCartItems(user.id);
        set({ cartItems: updatedItems, loadingCart: false });
      } catch (err) {
        console.error('Error adding to database cart:', err);
        set({ loadingCart: false });
        alert("Failed to add product to cart. Please sign out and sign in again to refresh your session.");
      }
    } else {
      // Guest local update
      const localCart = [...get().cartItems];
      const existingIdx = localCart.findIndex(
        item => item.productId === (product.productId || product.id) &&
          (item.size || '') === normSize &&
          (item.color || '') === normColor
      );

      if (existingIdx > -1) {
        const maxStock = localCart[existingIdx].stock != null ? localCart[existingIdx].stock : itemStock;
        const desiredQty = localCart[existingIdx].qty + qty;
        localCart[existingIdx].qty = maxStock != null && maxStock > 0 ? Math.min(desiredQty, maxStock) : desiredQty;
      } else {
        const initialQty = itemStock != null && itemStock > 0 ? Math.min(qty, itemStock) : qty;
        localCart.push({
          id: `guest_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          productId: product.productId || product.id,
          name: product.name,
          price: parsePrice(product.price),
          originalPrice: parsePrice(product.originalPrice || product.original || product.compare_price || Math.round(parsePrice(product.price) * 1.3)),
          category: product.category,
          category_id: product.category_id || null,
          subcategory_id: product.subcategory_id || null,
          subcategory: product.subcategory || product.type || '',
          sku: product.sku || '',
          qty: initialQty,
          stock: itemStock,
          size: normSize,
          color: normColor,
          image: product.img || product.image || (product.images && product.images[0]) || '/src/assets/cart/bangle1.webp',
          deliveryDate: 'Sep 12, 2025'
        });
      }
      set({ cartItems: localCart });
      localStorage.setItem('anika_guest_cart', JSON.stringify(localCart));
    }
  },
  updateCartQty: async (itemId, qty) => {
    const prevCart = get().cartItems;
    const targetItem = prevCart.find(i => i.id === itemId);
    if (!targetItem) return;

    const maxStock = targetItem.stock != null && targetItem.stock > 0 ? targetItem.stock : null;
    const validQty = maxStock ? Math.min(Math.max(1, qty), maxStock) : Math.max(1, qty);

    // 1. INSTANT OPTIMISTIC UPDATE: Updates UI immediately in 0ms
    const optimisticCart = prevCart.map(item =>
      item.id === itemId ? { ...item, qty: validQty } : item
    );
    set({ cartItems: optimisticCart });

    const user = get().user;
    if (user) {
      // 2. Persist to DB in background without blocking UI or re-fetching all items
      try {
        await cartService.updateCartItemQty(itemId, validQty);
      } catch (err) {
        console.error('Error updating cart item quantity:', err);
        // Rollback state if network failed
        set({ cartItems: prevCart });
      }
    } else {
      localStorage.setItem('anika_guest_cart', JSON.stringify(optimisticCart));
    }
  },

  removeFromCart: async (itemId) => {
    const prevCart = get().cartItems;
    const optimisticCart = prevCart.filter(item => item.id !== itemId);
    set({ cartItems: optimisticCart });

    const user = get().user;
    if (user) {
      try {
        await cartService.deleteCartItems([itemId]);
      } catch (err) {
        console.error('Error removing from cart:', err);
        set({ cartItems: prevCart });
      }
    } else {
      localStorage.setItem('anika_guest_cart', JSON.stringify(optimisticCart));
    }
  },

  removeSelectedFromCart: async (selectedIds) => {
    if (!selectedIds || selectedIds.length === 0) return;
    const prevCart = get().cartItems;
    const optimisticCart = prevCart.filter(item => !selectedIds.includes(item.id));
    set({ cartItems: optimisticCart });

    const user = get().user;
    if (user) {
      try {
        await cartService.deleteCartItems(selectedIds);
      } catch (err) {
        console.error('Error removing selected from cart:', err);
        set({ cartItems: prevCart });
      }
    } else {
      localStorage.setItem('anika_guest_cart', JSON.stringify(optimisticCart));
    }
  },

  refreshCart: async () => {
    const user = get().user;
    if (user) {
      try {
        const updated = await cartService.getCartItems(user.id);
        set({ cartItems: updated });
      } catch (err) {
        console.warn('Failed to refresh user cart:', err);
      }
    } else {
      const currentItems = get().cartItems;
      const pIds = currentItems.map(it => it.productId || it.id).filter(Boolean);
      if (pIds.length > 0) {
        try {
          const { data: prods } = await supabase
            .from('products')
            .select('id:product_id, stock, product_variants(id:variant_id, color, size, stock)')
            .in('product_id', pIds);
          if (prods && prods.length > 0) {
            const updated = currentItems.map(it => {
              const p = prods.find(prod => String(prod.id) === String(it.productId || it.id));
              if (!p) return it;
              const vars = p.product_variants || [];
              const s = String(it.size || '').trim().toLowerCase();
              const c = String(it.color || '').trim().toLowerCase();
              let matched = null;
              if (vars.length > 0) {
                matched = vars.find(v => {
                  const vs = String(v.size || '').trim().toLowerCase();
                  const vc = String(v.color || '').trim().toLowerCase();
                  return (s ? vs === s : true) && (c ? vc === c : true);
                }) || vars.find(v => s ? String(v.size || '').trim().toLowerCase() === s : true)
                   || vars.find(v => c ? String(v.color || '').trim().toLowerCase() === c : true)
                   || vars[0];
              }
              const realStock = matched
                ? Math.max(0, parseInt(matched.stock, 10) || 0)
                : Math.max(0, parseInt(p.stock, 10) || 0);
              return { ...it, stock: realStock };
            });
            set({ cartItems: updated });
            localStorage.setItem('anika_guest_cart', JSON.stringify(updated));
          }
        } catch (e) {
          console.warn('Failed to refresh guest cart stock:', e);
        }
      }
    }
  },

  // --- Synchronization Actions (Merge guest cart to DB) ---
  syncCart: async (userId) => {
    if (!userId) return;
    set({ loadingCart: true });

    try {
      // Sync Cart
      const guestCartJson = localStorage.getItem('anika_guest_cart');
      const guestCart = guestCartJson ? JSON.parse(guestCartJson) : [];
      const dbCart = await cartService.getCartItems(userId);

      // Merge items. If exists in both, use larger qty
      const mergedCart = [];

      // Add DB cart items first
      dbCart.forEach(dbItem => {
        mergedCart.push({
          user_id: userId,
          product_id: dbItem.productId,
          qty: dbItem.qty,
          size: dbItem.size,
          color: dbItem.storedColor ?? dbItem.color
        });
      });

      // Merge guest cart items
      guestCart.forEach(guestItem => {
        const existingIdx = mergedCart.findIndex(
          m => m.product_id === guestItem.productId && m.size === guestItem.size && m.color === guestItem.color
        );
        if (existingIdx > -1) {
          mergedCart[existingIdx].qty = Math.max(mergedCart[existingIdx].qty, guestItem.qty);
        } else {
          mergedCart.push({
            user_id: userId,
            product_id: guestItem.productId,
            qty: guestItem.qty,
            size: guestItem.size,
            color: guestItem.color
          });
        }
      });

      // Deduplicate mergedCart by product_id+size+color before syncing
      const dedupedCart = [];
      mergedCart.forEach(item => {
        const key = `${item.product_id}__${item.size || ''}__${item.color || ''}`;
        const existingIdx = dedupedCart.findIndex(d =>
          `${d.product_id}__${d.size || ''}__${d.color || ''}` === key
        );
        if (existingIdx > -1) {
          dedupedCart[existingIdx].qty = Math.max(dedupedCart[existingIdx].qty, item.qty);
        } else {
          dedupedCart.push({ ...item, size: item.size || '', color: item.color || '' });
        }
      });

      if (dedupedCart.length > 0) {
        try {
          await cartService.syncCartItems(dedupedCart);
        } catch (syncErr) {
          console.warn('Cart sync upsert failed (non-critical):', syncErr);
        }
      }
      localStorage.removeItem('anika_guest_cart');
      const finalCart = await cartService.getCartItems(userId);
      set({ cartItems: finalCart, loadingCart: false });

    } catch (err) {
      console.error('Failed to sync guest cart to database:', err);
      // Still try to load cart from DB so user doesn't see an empty cart
      try {
        const fallbackCart = await cartService.getCartItems(userId);
        set({ cartItems: fallbackCart, loadingCart: false });
      } catch {
        set({ loadingCart: false });
      }
    }
  },
  syncProfileFromMetadata: async (user) => {
    if (!user) return;

    const { error } = await supabase
      .from("users")
      .upsert(
        {
          id: user.id,
          email: user.email,
          name: user.user_metadata?.name ?? "",
        },
        {
          onConflict: "id",
        }
      );
    if (error) {
      console.error("Profile sync failed:", error);
    }
  },
}));