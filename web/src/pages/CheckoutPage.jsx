import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { authService } from "../services/authService";
import { orderService } from "../services/orderService";
import { emailService } from "../services/emailService";
import { useStore } from "../hooks/useStore";
import { supabase } from "../lib/supabase";
import { icarryService } from "../services/icarryService";
import { shippingService, normState } from "../services/shippingService";
import { couponService } from "../services/couponService";
import "./CheckoutPage.css";
import Navbar from "../components/SiteHeader";
import TopBar from "../components/TopBar";
import Footer from "../components/SiteFooter";
import Toast from "../components/Toast";
import SEO from "../components/SEO";
import UpiIcon from "../assets/upi.svg";
import VisaIcon from "../assets/visa.svg";
import MastercardIcon from "../assets/mastercard.svg";
import PaymentMorePopup from "../components/PaymentMorePopup";
import { getOriginalImageUrl } from '../utils/imageUtils';

// Fast in-memory cache for verified pincodes across user actions
const clientPincodeCache = new Map();
import { getNavPath } from "../services/categoryRoute";
import { getColorName, getColorStyle } from "../utils/colorUtils";

let razorpayScriptPromise = null;
const loadRazorpayScript = () => {
  if (typeof window !== "undefined" && window.Razorpay) {
    return Promise.resolve(true);
  }
  if (razorpayScriptPromise) {
    return razorpayScriptPromise;
  }
  razorpayScriptPromise = new Promise((resolve) => {
    if (typeof window === "undefined") {
      resolve(false);
      return;
    }
    const existing = document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
    if (existing) {
      if (window.Razorpay) {
        resolve(true);
      } else {
        existing.addEventListener("load", () => resolve(true));
        existing.addEventListener("error", () => resolve(false));
      }
      return;
    }
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => {
      razorpayScriptPromise = null;
      resolve(false);
    };
    document.body.appendChild(script);
  });
  return razorpayScriptPromise;
};

const parsePrice = (priceVal) => {
  if (typeof priceVal === 'number') return priceVal;
  return parseFloat(String(priceVal).replace(/[₹,\s]/g, "")) || 0;
};

const indianStates = [
  "Tamil Nadu", "Andhra Pradesh", "Assam", "Bihar", "Chhattisgarh",
  "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Karnataka", "Kerala",
  "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram",
  "Nagaland", "Odisha", "Punjab", "Rajasthan", "Sikkim",
  "Telangana", "Tripura", "Uttar Pradesh", "West Bengal",
  "Delhi", "Jammu & Kashmir",
  "Arunachal Pradesh", "Jharkhand", "Uttarakhand", "Puducherry",
  "Chandigarh", "Ladakh", "Andaman & Nicobar Islands", "Lakshadweep",
];

// Indian mobile number validation (exactly 10 digits starting with 6, 7, 8, or 9; no spaces, symbols, +91, or leading 0)
const isValidIndianMobile = (phone) => /^[6-9]\d{9}$/.test(String(phone || '').trim());

// Helper to normalize phone number by stripping common prefixes like +91, 91, or leading 0 if followed by 10 digits
const cleanIndianMobile = (raw) => {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]/.test(digits.slice(2))) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0') && /^[6-9]/.test(digits.slice(1))) {
    return digits.slice(1);
  }
  return digits.slice(0, 10);
};

// Fallback pincode validation regex helper
const isValidPincodeRegex = (pin) => /^\d{6}$/.test(String(pin || '').trim());

const emptyForm = {
  firstName: "",
  lastName: "",
  email: "",
  mobile: "",
  flat: "",
  area: "",
  city: "",
  pinCode: "",
  state: "Tamil Nadu",
  isDefault: false,
};

export default function CheckoutPage() {
  const [addresses, setAddresses] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [errors, setErrors] = useState({});
  const [toast, setToast] = useState({ message: "", type: "" });
  const [userId, setUserId] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);

  // Inline checkout login states (shown only when guest reaches checkout)
  const [loginEmail, setLoginEmail] = useState("");
  const [loginStep, setLoginStep] = useState("email"); // "email" | "otp"
  const [loginOtp, setLoginOtp] = useState(["", "", "", "", "", ""]);
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginGoogleLoading, setLoginGoogleLoading] = useState(false);
  const [loginResending, setLoginResending] = useState(false);
  const [loginError, setLoginError] = useState("");
  const otpInputRefs = useRef([]);

  // Layout states
  const [paymentMethod, setPaymentMethod] = useState('RAZORPAY');
  const [isAddingNewAddress, setIsAddingNewAddress] = useState(false);
  const [discountInput, setDiscountInput] = useState("");
  const [appliedDiscount, setAppliedDiscount] = useState(null);
  const [activeCoupons, setActiveCoupons] = useState([]);

  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [pincodeServiceable, setPincodeServiceable] = useState(null);
  const [pincodeChecking, setPincodeChecking] = useState(false);
  const activePincodeCheckRef = useRef(null);
  const [rates, setRates] = useState([]);
  const [ratesLoaded, setRatesLoaded] = useState(false);
  const [pinState, setPinState] = useState(null);

  const navigate = useNavigate();
  const location = useLocation();
  const [codServiceable, setCodServiceable] = useState(true);
  const isCODAvailable = pincodeServiceable !== false && codServiceable;

  const categories = useStore((state) => state.categories);
  const storeUser = useStore((state) => state.user);
  const sessionLoading = useStore((state) => state.sessionLoading);

  const handleNavClick = (link) => {
    navigate(getNavPath(link, categories));
  };

  // fetch addresses from Supabase
  const fetchAddresses = async (userEmail) => {
    try {
      const user = await authService.getUser();
      if (!user) return;

      const data = await orderService.getAddresses(user.id);
      if (data && data.length > 0) {
        setAddresses(data);
        const addr = data[0];
        setSelectedId(addr.address_id);

        const parts = (addr.full_name || "").split(" ");
        const firstName = parts[0] || "";
        const lastName = parts.slice(1).join(" ") || "";
        setForm({
          firstName,
          lastName,
          email: userEmail || "",
          mobile: addr.phone_number || "",
          flat: addr.address_line1 || "",
          area: addr.address_line2 || "",
          city: addr.city || "",
          pinCode: addr.postal_code || "",
          state: addr.state || "Tamil Nadu",
          isDefault: addr.is_default || false,
        });
      }
    } catch (err) {
      console.error("Error loading addresses:", err);
    }
  };

  // fetch userId and addresses on mount
  useEffect(() => {
    let mounted = true;
    authService.getSession()
      .then((session) => {
        if (!mounted) return;
        if (session?.user) {
          setUserId(session.user.id);
          const emailVal = session.user.email || "";
          setForm(f => ({ ...f, email: emailVal }));
          fetchAddresses(emailVal);
        }
      })
      .catch((err) => {
        console.warn("Error checking checkout session:", err);
      })
      .finally(() => {
        if (mounted) setAuthChecked(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Keep CheckoutPage synced whenever user signs in or out (e.g. inline login or header)
  useEffect(() => {
    if (storeUser?.id) {
      setAuthChecked(true);
      if (storeUser.id !== userId) {
        setUserId(storeUser.id);
        const emailVal = storeUser.email || "";
        setForm(f => ({ ...f, email: emailVal }));
        fetchAddresses(emailVal);
      }
    } else if (!sessionLoading && authChecked) {
      setUserId(null);
      setAddresses([]);
      setSelectedId(null);
    }
  }, [storeUser, sessionLoading]);

  // If selectedId is null and user has addresses, pick the first address by default
  useEffect(() => {
    if (selectedId === null && addresses.length > 0 && !isAddingNewAddress) {
      const firstAddr = addresses[0];
      setSelectedId(firstAddr.address_id);
      const parts = (firstAddr.full_name || "").split(" ");
      const firstName = parts[0] || "";
      const lastName = parts.slice(1).join(" ") || "";
      setForm(f => ({
        ...f,
        firstName: f.firstName || firstName,
        lastName: f.lastName || lastName,
        mobile: f.mobile || firstAddr.phone_number || "",
        flat: f.flat || firstAddr.address_line1 || "",
        area: f.area || firstAddr.address_line2 || "",
        city: f.city || firstAddr.city || "",
        pinCode: f.pinCode || firstAddr.postal_code || "",
        state: f.state || firstAddr.state || "Tamil Nadu",
      }));
    }
  }, [addresses, selectedId, isAddingNewAddress]);

  const validate = () => {
    const e = {};
    if (form.email && !/\S+@\S+\.\S+/.test(form.email)) {
      e.email = "Valid email is required";
    }

    const hasSelectedAddress = selectedId && !isAddingNewAddress && addresses.some(a => a.address_id === selectedId);

    if (hasSelectedAddress) {
      // Also verify that the selected saved address has a valid 10-digit Indian mobile number
      const selectedAddr = addresses.find(a => a.address_id === selectedId);
      const phoneToCheck = selectedAddr?.phone_number || selectedAddr?.phone || selectedAddr?.mobile || form.mobile;
      if (!isValidIndianMobile(phoneToCheck)) {
        e.mobile = "Mobile number must be 10 digits starting with 9, 8, 7, or 6 (without +91, 0, or spaces)";
      }
    } else {
      if (!form.firstName.trim()) e.firstName = "First name is required";
      if (!form.mobile.trim()) {
        e.mobile = "Mobile number is required";
      } else if (!isValidIndianMobile(form.mobile)) {
        e.mobile = "Mobile number must be 10 digits starting with 9, 8, 7, or 6 (without +91, 0, or spaces)";
      }
      if (!form.flat.trim()) e.flat = "Address is required";
      if (!form.pinCode.trim() || !isValidPincodeRegex(form.pinCode)) {
        e.pinCode = "Valid 6-digit PIN required";
      } else if (pincodeServiceable === false) {
        e.pinCode = "Pincode not serviceable for delivery";
      } else if (pinStateError) {
        e.pinCode = pinStateError;
      }
    }
    return e;
  };

  const showToast = (message, type = "success") => {
    setToast({ message: "", type: "" });
    setTimeout(() => setToast({ message, type }), 10);
  };

  // ── Inline Checkout Auth Handlers (Only asked on Checkout when guest) ──
  const handleCheckoutAuthSuccess = async () => {
    try {
      const session = await authService.getSession();
      if (session?.user) {
        setUserId(session.user.id);
        setAuthChecked(true);
        const emailVal = session.user.email || "";
        setForm((f) => ({ ...f, email: emailVal }));
        fetchAddresses(emailVal);
      }
    } catch (e) {
      console.warn("Session refresh after checkout login failed:", e);
    }
    setLoginStep("email");
    setLoginOtp(["", "", "", "", "", ""]);
    setLoginError("");
  };

  const handleCheckoutSendOtp = async () => {
    if (loginLoading || loginGoogleLoading) return;
    const trimmedEmail = loginEmail.trim();
    if (!trimmedEmail) {
      const msg = "Please enter your email.";
      setLoginError(msg);
      showToast(msg, "error");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      const msg = "Please enter a valid email";
      setLoginError(msg);
      showToast(msg, "error");
      return;
    }

    setLoginError("");
    setLoginLoading(true);
    try {
      const existingUser = await authService.checkUserExists(trimmedEmail);
      await authService.signInWithOtp(trimmedEmail, {
        shouldCreateUser: !existingUser,
      });
      setLoginStep("otp");
      setLoginOtp(["", "", "", "", "", ""]);
      showToast("OTP sent to your email!", "success");
      setTimeout(() => otpInputRefs.current[0]?.focus(), 50);
    } catch (error) {
      const rawMsg = error?.message || "";
      const friendlyMsg = /unable to validate email|invalid format|invalid email|valid email/i.test(rawMsg)
        ? "Please enter a valid email"
        : (rawMsg || "Failed to send OTP. Please try again.");
      setLoginError(friendlyMsg);
      showToast(friendlyMsg, "error");
    } finally {
      setLoginLoading(false);
    }
  };

  const handleCheckoutOtpChange = (index, value) => {
    const digit = value.replace(/\D/g, "").slice(-1);
    const nextOtp = [...loginOtp];
    nextOtp[index] = digit;
    setLoginOtp(nextOtp);
    if (loginError) setLoginError("");
    if (digit && index < 5) {
      otpInputRefs.current[index + 1]?.focus();
    }
  };

  const handleCheckoutOtpKeyDown = (index, e) => {
    if (e.key === "Backspace" && !loginOtp[index] && index > 0) {
      otpInputRefs.current[index - 1]?.focus();
    } else if (e.key === "Enter" && !loginLoading) {
      e.preventDefault();
      handleCheckoutVerifyOtp();
    }
  };

  const handleCheckoutOtpPaste = (e) => {
    e.preventDefault();
    const pasted = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    const nextOtp = ["", "", "", "", "", ""];
    pasted.split("").forEach((ch, idx) => {
      nextOtp[idx] = ch;
    });
    setLoginOtp(nextOtp);
    if (loginError) setLoginError("");
    otpInputRefs.current[Math.min(pasted.length, 5)]?.focus();
  };

  const handleCheckoutVerifyOtp = async () => {
    if (loginLoading || loginGoogleLoading) return;
    const code = loginOtp.join("");
    if (code.length < 6) {
      const msg = "Please enter all 6 digits.";
      setLoginError(msg);
      showToast(msg, "error");
      return;
    }

    setLoginError("");
    setLoginLoading(true);
    try {
      await authService.verifyOtp(loginEmail.trim(), code, "email");
      showToast("Login successful! You can now complete your order.", "success");
      await handleCheckoutAuthSuccess();
    } catch (error) {
      const rawMsg = error?.message || "";
      const friendlyMsg = /token|otp|expired|invalid/i.test(rawMsg)
        ? "Invalid OTP. Please check and try again."
        : (rawMsg || "Invalid OTP. Please try again.");
      setLoginError(friendlyMsg);
      showToast(friendlyMsg, "error");
    } finally {
      setLoginLoading(false);
    }
  };

  const handleCheckoutResendOtp = async () => {
    if (loginResending || loginLoading) return;
    setLoginResending(true);
    setLoginError("");
    setLoginOtp(["", "", "", "", "", ""]);
    otpInputRefs.current[0]?.focus();
    try {
      await authService.signInWithOtp(loginEmail.trim());
      showToast("OTP resent to your email!", "success");
    } catch (error) {
      const msg = error?.message || "Failed to resend OTP.";
      setLoginError(msg);
      showToast(msg, "error");
    } finally {
      setLoginResending(false);
    }
  };

  const handleCheckoutGoogleLogin = async () => {
    if (loginLoading || loginGoogleLoading) return;
    setLoginError("");
    setLoginGoogleLoading(true);
    try {
      await authService.signInWithGoogleFirebase();
      showToast("Google login successful!", "success");
      await handleCheckoutAuthSuccess();
    } catch (error) {
      console.error("Google checkout login error:", error);
      if (error?.code === "auth/popup-closed-by-user") {
        setLoginGoogleLoading(false);
        return;
      }
      const msg = error?.message || "Failed to sign in with Google.";
      setLoginError(msg);
      showToast(msg, "error");
    } finally {
      setLoginGoogleLoading(false);
    }
  };

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    let finalVal = type === "checkbox" ? checked : value;
    if (name === "mobile") {
      finalVal = cleanIndianMobile(value);
    }
    setForm((f) => ({ ...f, [name]: finalVal }));
    setErrors((err) => ({ ...err, [name]: undefined }));
  };

  const handleSelectAddressCard = (addr) => {
    setSelectedId(addr.address_id);
    setIsAddingNewAddress(false);
    const parts = (addr.full_name || "").split(" ");
    const firstName = parts[0] || "";
    const lastName = parts.slice(1).join(" ") || "";
    setForm({
      firstName,
      lastName,
      email: form.email || "",
      mobile: addr.phone_number || "",
      flat: addr.address_line1 || "",
      area: addr.address_line2 || "",
      city: addr.city || "",
      pinCode: addr.postal_code || "",
      state: addr.state || "Tamil Nadu",
      isDefault: addr.is_default || false,
    });
    setErrors({});
  };

  // Instant-cached & debounced iCarry pincode serviceability check
  useEffect(() => {
    const pin = (form.pinCode || "").trim();
    if (!isValidPincodeRegex(pin)) {
      setPincodeServiceable(null);
      setPincodeChecking(false);
      activePincodeCheckRef.current = null;
      return;
    }

    // 1. Instant cache hit: 0ms response!
    if (clientPincodeCache.has(pin)) {
      const cached = clientPincodeCache.get(pin);
      const isServ = typeof cached === 'object' ? cached.serviceable : cached;
      const isCod = typeof cached === 'object' ? cached.isCodSupported : true;
      setPincodeServiceable(isServ);
      setCodServiceable(isCod);
      setPincodeChecking(false);
      activePincodeCheckRef.current = Promise.resolve(isServ);
      if (isServ) {
        setErrors((prev) => ({ ...prev, pinCode: undefined }));
      } else {
        setErrors((prev) => ({
          ...prev,
          pinCode: "Pincode not serviceable for delivery",
        }));
      }
      return;
    }

    let active = true;
    setPincodeChecking(true);

    const checkPromise = new Promise(async (resolve) => {
      try {
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Pincode check timed out")), 3500)
        );
        const res = await Promise.race([
          icarryService.checkPincode(pin),
          timeoutPromise
        ]);

        if (!active) return resolve(true);

        let serviceable = true;
        let isCodSupported = true;
        if (res && res.success === 1 && Array.isArray(res.msg) && res.msg.length > 0) {
          serviceable = res.msg.some(
            (m) => m.prepaid === 'Y' || m.prepaid === 'U' || !m.prepaid
          );
          // Check if any courier explicitly supports COD for this pincode
          const hasCodCourier = res.msg.some(
            (m) => m.cod === 'Y' || m.cod === 'U'
          );
          isCodSupported = hasCodCourier || res.msg.some((m) => m.cod !== 'N');
        } else if (res && (res.success === 0 || (Array.isArray(res.msg) && res.msg.length === 0))) {
          serviceable = false;
          isCodSupported = false;
        } else {
          serviceable = isValidPincodeRegex(pin);
          isCodSupported = true;
        }

        clientPincodeCache.set(pin, { serviceable, isCodSupported });
        if (active) {
          setPincodeServiceable(serviceable);
          setCodServiceable(isCodSupported);
          if (serviceable) {
            setErrors((prev) => ({ ...prev, pinCode: undefined }));
          } else {
            setErrors((prev) => ({
              ...prev,
              pinCode: "Pincode not serviceable for delivery",
            }));
          }
        }
        resolve(serviceable);
      } catch (err) {
        console.warn("iCarry pincode check failed or timed out, failing open to regex:", err);
        const fallback = isValidPincodeRegex(pin);
        clientPincodeCache.set(pin, { serviceable: fallback, isCodSupported: true });
        if (active) {
          setPincodeServiceable(fallback);
          setCodServiceable(true);
        }
        resolve(fallback);
      } finally {
        if (active) {
          setPincodeChecking(false);
        }
      }
    });

    activePincodeCheckRef.current = checkPromise;

    return () => {
      active = false;
    };
  }, [form.pinCode]);

  // Load shipping rates once
  useEffect(() => {
    shippingService.getRates()
      .then((r) => { setRates(r); setRatesLoaded(true); })
      .catch((err) => console.error("Failed to load shipping rates:", err));

    // Preload Razorpay SDK script on page mount so it is ready instantaneously
    loadRazorpayScript().catch((err) => console.warn("Preloading Razorpay script failed:", err));
  }, []);

  // Look up which state the pincode belongs to
  useEffect(() => {
    const pin = (form.pinCode || "").trim();
    if (!isValidPincodeRegex(pin)) { setPinState(null); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      const info = await shippingService.lookupPincode(pin);
      if (cancelled) return;
      setPinState(info?.state || null);
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
  }, [form.pinCode]);

  const pinStateError =
    pinState && form.state && normState(pinState) !== normState(form.state)
      ? `PIN ${form.pinCode} belongs to ${pinState}, not ${form.state}`
      : "";

  const handleApplyDiscount = async (customCode = null) => {
    const rawCode = typeof customCode === "string" ? customCode : discountInput;
    const code = (rawCode || "").trim().toUpperCase();
    if (!code) {
      showToast("Please enter a discount code.", "warning");
      return;
    }
    setDiscountInput(code);

    try {
      const res = await couponService.validateCoupon(code, subtotal, checkoutItems, categories, userId);
      if (res.valid) {
        setAppliedDiscount({
          code: res.code,
          couponId: res.coupon?.id || null,
          discountAmount: res.discountAmount,
          pct: res.pct || 0,
          type: res.type,
          description: res.coupon?.description || "",
          categoryName: res.categoryName || null,
        });
        showToast(
          res.categoryName
            ? `Coupon ${res.code} applied for "${res.categoryName}" items!`
            : `Coupon ${res.code} applied successfully!`,
          "success"
        );
      } else {
        setAppliedDiscount(null);
        showToast(res.error || res.message || "Invalid coupon code.", "error");
      }
    } catch (err) {
      setAppliedDiscount(null);
      showToast(err.message || "Failed to validate coupon.", "error");
    }
  };

  const handleRemoveDiscount = () => {
    setAppliedDiscount(null);
    setDiscountInput("");
    showToast("Coupon removed.", "info");
  };

  const handleCouponBadgeClick = (code) => {
    if (appliedDiscount?.code?.toUpperCase() === code?.toUpperCase()) {
      showToast(`Coupon ${code} is already applied!`, "info");
      return;
    }
    handleApplyDiscount(code);
  };

  // Persistent checkout product / items across mobile reloads
  const [persistedProduct, setPersistedProduct] = useState(() => {
    if (location.state?.product) {
      try {
        sessionStorage.setItem("faywalk_checkout_product", JSON.stringify(location.state.product));
        localStorage.setItem("faywalk_checkout_product", JSON.stringify(location.state.product));
      } catch { }
      return location.state.product;
    }
    try {
      const saved = sessionStorage.getItem("faywalk_checkout_product") || localStorage.getItem("faywalk_checkout_product");
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const [persistedSelectedItems, setPersistedSelectedItems] = useState(() => {
    if (location.state?.selectedItems && location.state.selectedItems.length > 0) {
      try {
        sessionStorage.setItem("faywalk_checkout_selected_items", JSON.stringify(location.state.selectedItems));
        localStorage.setItem("faywalk_checkout_selected_items", JSON.stringify(location.state.selectedItems));
      } catch { }
      return location.state.selectedItems;
    }
    try {
      const saved = sessionStorage.getItem("faywalk_checkout_selected_items") || localStorage.getItem("faywalk_checkout_selected_items");
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  useEffect(() => {
    if (location.state?.product) {
      setPersistedProduct(location.state.product);
      try {
        sessionStorage.setItem("faywalk_checkout_product", JSON.stringify(location.state.product));
        localStorage.setItem("faywalk_checkout_product", JSON.stringify(location.state.product));
      } catch { }
    }
    if (location.state?.selectedItems && location.state.selectedItems.length > 0) {
      setPersistedSelectedItems(location.state.selectedItems);
      try {
        sessionStorage.setItem("faywalk_checkout_selected_items", JSON.stringify(location.state.selectedItems));
        localStorage.setItem("faywalk_checkout_selected_items", JSON.stringify(location.state.selectedItems));
      } catch { }
    }
  }, [location.state]);

  const clearCheckoutStorage = () => {
    try {
      sessionStorage.removeItem("faywalk_checkout_product");
      sessionStorage.removeItem("faywalk_checkout_selected_items");
      localStorage.removeItem("faywalk_checkout_product");
      localStorage.removeItem("faywalk_checkout_selected_items");
    } catch { }
  };

  // Compute checkout items and totals
  const hasCartSelection = (location.state?.selectedItems && location.state.selectedItems.length > 0) ||
    (!location.state?.product && persistedSelectedItems && persistedSelectedItems.length > 0);

  const checkoutProduct = hasCartSelection ? null : (location.state?.product || persistedProduct);
  const selectedCartItems = (location.state?.selectedItems && location.state.selectedItems.length > 0)
    ? location.state.selectedItems
    : persistedSelectedItems;
  const cartItems = useStore((state) => state.cartItems);
  const rawCheckoutItems = checkoutProduct
    ? [checkoutProduct]
    : (selectedCartItems && selectedCartItems.length > 0 ? selectedCartItems : cartItems);

  // Live stock overrides fetched directly from database
  const [stockOverrides, setStockOverrides] = useState({});

  useEffect(() => {
    const fetchLiveStock = async () => {
      const pIds = rawCheckoutItems.map(it => it.productId || it.product_id || it.id).filter(Boolean);
      if (pIds.length === 0) return;
      try {
        const { data: prods } = await supabase
          .from('products')
          .select('id:product_id, stock, product_variants(id:variant_id, color, size, stock)')
          .in('product_id', pIds);

        if (prods && prods.length > 0) {
          const map = {};
          rawCheckoutItems.forEach(item => {
            const pId = item.productId || item.product_id || item.id;
            const p = prods.find(prod => String(prod.id) === String(pId));
            if (p) {
              const vars = p.product_variants || [];
              const itemSize = String(item.size || item.selectedSize || '').trim().toLowerCase();
              const itemColor = String(item.color || item.selectedColor || '').trim().toLowerCase();
              let matched = null;
              if (vars.length > 0) {
                matched = vars.find(v => {
                  const s = String(v.size || '').trim().toLowerCase();
                  const c = String(v.color || '').trim().toLowerCase();
                  return (itemSize ? s === itemSize : true) && (itemColor ? c === itemColor : true);
                }) || vars.find(v => itemSize ? String(v.size || '').trim().toLowerCase() === itemSize : true)
                  || vars.find(v => itemColor ? String(v.color || '').trim().toLowerCase() === itemColor : true)
                  || vars[0];
              }
              const stockVal = matched
                ? Math.max(0, parseInt(matched.stock, 10) || 0)
                : Math.max(0, parseInt(p.stock, 10) || 0);
              map[item.id || pId] = stockVal;
            }
          });
          setStockOverrides(map);
        }
      } catch (err) {
        console.warn('Failed to verify live stock in checkout:', err);
      }
    };
    fetchLiveStock();
  }, [rawCheckoutItems.length]);

  const checkoutItems = rawCheckoutItems.map(item => {
    const key = item.id || item.productId || item.product_id;
    const rawStock = stockOverrides[key] !== undefined
      ? stockOverrides[key]
      : (item.stock !== undefined && item.stock !== null
        ? item.stock
        : (item.stockCount !== undefined && item.stockCount !== null ? item.stockCount : null));
    const stockLimit = rawStock != null && !isNaN(parseInt(rawStock, 10)) ? parseInt(rawStock, 10) : null;
    const rawQty = Math.max(1, parseInt(item.qty, 10) || 1);
    const realQty = stockLimit != null && stockLimit > 0 ? Math.min(rawQty, stockLimit) : rawQty;
    const isOutOfStock = stockLimit !== null && stockLimit <= 0;
    const isClamped = stockLimit != null && stockLimit > 0 && rawQty > stockLimit;

    return {
      ...item,
      stock: stockLimit,
      qty: isOutOfStock ? 0 : realQty,
      requestedQty: rawQty,
      isOutOfStock,
      isClamped,
    };
  });

  const subtotal = checkoutItems.reduce(
    (sum, item) => sum + (parsePrice(item.price) || 0) * (Number(item.qty) || 0),
    0
  );

  // Fetch active coupons based on initialized subtotal and userId
  useEffect(() => {
    couponService.getActiveCoupons(subtotal, userId).then((list) => {
      setActiveCoupons(list || []);
    }).catch((err) => {
      console.warn("Failed to load active coupons:", err);
    });
  }, [userId, subtotal]);

  const discountAmount = appliedDiscount
    ? (typeof appliedDiscount.discountAmount === "number"
      ? appliedDiscount.discountAmount
      : Math.round((subtotal * (appliedDiscount.pct || 0)) / 100))
    : 0;

  const isAddressServiceable =
    isValidPincodeRegex(form.pinCode) && pincodeServiceable !== false && !pinStateError;
  const shippingFee = isAddressServiceable
    ? shippingService.calcFee(rates, form.state, subtotal - discountAmount)
    : 0;

  const gstIncluded = subtotal > 0 ? Math.round(subtotal - (subtotal / 1.03)) : 0;
  const platformFee = 0;
  const grandTotal = subtotal - discountAmount + shippingFee + platformFee;

  const totalQuantity = checkoutItems.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
  const primaryItem = checkoutItems[0] || null;
  const primaryItemPrice = primaryItem ? parsePrice(primaryItem.price) : 0;

  const handleCheckoutSubmit = async (e) => {
    if (e) e.preventDefault();

    // Stock validation
    const outOfStockItem = checkoutItems.find(item => item.isOutOfStock);
    if (outOfStockItem) {
      setIsProcessingPayment(false);
      showToast(`Cannot proceed: "${outOfStockItem.name}" is out of stock.`, "error");
      return;
    }

    if (checkoutItems.length === 0 || totalQuantity === 0) {
      setIsProcessingPayment(false);
      showToast("Your checkout has no valid items.", "error");
      return;
    }

    // 1. Immediate synchronous form validation (< 1ms)
    const eErrors = validate();
    if (Object.keys(eErrors).length > 0) {
      setErrors(eErrors);
      const firstErrMsg = Object.values(eErrors)[0] || "Please fill all required shipping information.";
      showToast(firstErrMsg, "error");
      return;
    }

    // 2. Instantly update button to loading state (0ms delay)
    setIsProcessingPayment(true);

    try {
      if (!ratesLoaded) {
        setIsProcessingPayment(false);
        showToast("Loading shipping rates, please wait a moment...", "warning");
        return;
      }

      if (pincodeChecking && activePincodeCheckRef.current) {
        try {
          const isServ = await activePincodeCheckRef.current;
          if (isServ === false) {
            setIsProcessingPayment(false);
            showToast("Delivery is not available for this pincode.", "error");
            return;
          }
        } catch (_) { }
      } else if (pincodeServiceable === false) {
        setIsProcessingPayment(false);
        showToast("Delivery is not available for this pincode.", "error");
        return;
      }

      const session = await authService.getSession();
      const currentUserId = session?.user?.id || userId;
      if (!currentUserId) {
        showToast("You must be logged in to place an order.", "error");
        setIsProcessingPayment(false);
        return;
      }
      let activeAddrId = selectedId;
      const fullName = `${form.firstName} ${form.lastName}`.trim();

      if (!selectedId || isAddingNewAddress) {
        const inserted = await orderService.createAddress({
          user_id: currentUserId,
          full_name: fullName,
          phone_number: form.mobile,
          address_line1: form.flat,
          address_line2: form.area,
          city: form.city,
          state: form.state,
          postal_code: form.pinCode,
          is_default: form.isDefault,
        });

        const newAddr = Array.isArray(inserted) ? inserted[0] : inserted;
        if (newAddr && newAddr.address_id) {
          setAddresses((prev) => [...prev, newAddr]);
          activeAddrId = newAddr.address_id;
          setSelectedId(newAddr.address_id);
          setIsAddingNewAddress(false);
        }
      } else {
        const selectedAddressObj = addresses.find(a => a.address_id === selectedId);
        const isModified = selectedAddressObj && (
          selectedAddressObj.full_name !== fullName ||
          selectedAddressObj.phone_number !== form.mobile ||
          selectedAddressObj.address_line1 !== form.flat ||
          selectedAddressObj.address_line2 !== form.area ||
          selectedAddressObj.city !== form.city ||
          selectedAddressObj.state !== form.state ||
          selectedAddressObj.postal_code !== form.pinCode
        );

        if (isModified) {
          await orderService.updateAddress(selectedId, {
            full_name: fullName,
            phone_number: form.mobile,
            address_line1: form.flat,
            address_line2: form.area,
            city: form.city,
            state: form.state,
            postal_code: form.pinCode,
            is_default: form.isDefault,
          });

          setAddresses((prev) =>
            prev.map((a) =>
              a.address_id === selectedId
                ? {
                  ...a,
                  full_name: fullName,
                  phone_number: form.mobile,
                  address_line1: form.flat,
                  address_line2: form.area,
                  city: form.city,
                  state: form.state,
                  postal_code: form.pinCode,
                }
                : a
            )
          );
        }
      }

      await proceedToPlaceOrder(activeAddrId);

    } catch (err) {
      showToast("Failed to process shipping details: " + err.message, "error");
      setIsProcessingPayment(false);
    }
  };

  const proceedToPlaceOrder = async (addressId) => {
    if (checkoutItems.length === 0) {
      showToast("No items to checkout.", "error");
      setIsProcessingPayment(false);
      return;
    }

    try {
      const session = await authService.getSession();
      const token = session?.access_token;
      const activeUserId = session?.user?.id || userId;
      if (!token || !activeUserId) {
        showToast("Please log in to place your order.", "error");
        setIsProcessingPayment(false);
        return;
      }

      const clearOrderedCartItems = async () => {
        if (checkoutProduct) return;
        const removeFromCart = useStore.getState().removeFromCart;
        const currentCart = useStore.getState().cartItems || [];
        for (const item of checkoutItems) {
          const matchedCartRow =
            currentCart.find((c) => String(c.id) === String(item.id)) ||
            currentCart.find((c) =>
              String(c.productId || c.product_id || c.id) === String(item.productId || item.product_id || item.id) &&
              String(c.size || "").trim().toLowerCase() === String(item.size || "").trim().toLowerCase() &&
              String(c.color || "").trim().toLowerCase() === String(item.color || "").trim().toLowerCase()
            );
          if (matchedCartRow) {
            await removeFromCart(matchedCartRow.id);
          }
        }
      };

      if (paymentMethod === "COD") {
        const mainItem = checkoutItems[0];

        const { data, error } = await supabase
          .from("orders")
          .insert({
            user_id: activeUserId,
            address_id: addressId ? Number(addressId) : null,
            item_name: checkoutItems.length > 1
              ? `${mainItem.name} + ${checkoutItems.length - 1} other(s)`
              : mainItem.name,
            quantity: checkoutItems.reduce((sum, item) => sum + (item.qty || 1), 0),
            total_price: grandTotal,
            shipping_fee: shippingFee || 0,
            discount_amount: discountAmount || 0,
            coupon_code: appliedDiscount?.code || null,
            payment: "COD",
            type: "Regular",
            status: "Order Placed",
            delivery_status: "Pending Booking",
            delivery_provider: "iCarry",
          })
          .select()
          .single();

        if (error) throw error;

        const generatedOrderId = data.id;

        const orderItemsToInsert = checkoutItems.map(item => ({
          order_id: generatedOrderId,
          product_id: item.productId || item.product_id || item.id || null,
          product_name: item.name,
          quantity: item.qty || 1,
          price: parsePrice(item.price),
          size: item.size || null,
          color: item.color || null,
          image_url: item.img || item.image || (item.images && item.images[0]) || null,
          sku: item.sku || item.sku_id || 'N/A',
          category: item.category || item.category_name || item.categories?.name || 'N/A',
        }));

        const { error: itemsError } = await supabase
          .from("order_items")
          .insert(orderItemsToInsert);

        if (itemsError) throw itemsError;

        if (appliedDiscount) {
          couponService.recordCouponUsage({
            couponId: appliedDiscount.couponId,
            couponCode: appliedDiscount.code,
            userId: activeUserId,
            orderId: generatedOrderId,
          });
        }

        // Auto-book courier shipment with iCarry for COD order
        try {
          console.log(`[Checkout] Auto-booking COD courier shipment for order #${generatedOrderId}...`);
          const bookingRes = await icarryService.bookCodOrder(generatedOrderId);
          console.log("[Checkout] iCarry COD booking result:", bookingRes);
        } catch (bookingErr) {
          console.warn("[Checkout] iCarry COD auto-booking notice (admin can retry from dashboard):", bookingErr);
        }

        emailService.sendOrderNotificationEmail({
          orderId: generatedOrderId,
          customerName: `${form.firstName} ${form.lastName}`.trim(),
          customerEmail: session?.user?.email || form.email || "N/A",
          customerPhone: form.mobile || "N/A",
          paymentMethod: "Cash on Delivery (COD)",
          address: {
            name: `${form.firstName} ${form.lastName}`.trim(),
            mobile: form.mobile,
            flat: form.flat,
            area: form.area,
            city: form.city,
            state: form.state,
            pincode: form.pinCode,
          },
          items: orderItemsToInsert,
          totalPrice: grandTotal,
          subtotal: subtotal,
          discount: discountAmount,
          shippingFee: shippingFee,
        });

        await clearOrderedCartItems();

        clearCheckoutStorage();
        showToast("Order placed successfully via Cash on Delivery!", "success");
        setTimeout(() => {
          navigate("/profile/orders");
        }, 2000);
      } else {
        const isLoaded = await loadRazorpayScript();
        if (!isLoaded) {
          showToast("Failed to load Razorpay SDK. Please check your connection.", "error");
          setIsProcessingPayment(false);
          return;
        }

        const paymentItems = checkoutItems.map(item => ({
          productId: item.productId || item.product_id || item.id || null,
          name: item.name,
          price: parsePrice(item.price),
          quantity: item.qty || 1,
          size: item.size || null,
          color: item.color || null,
          image: item.img || item.image || (item.images && item.images[0]) || null,
          sku: item.sku || item.sku_id || null,
        }));

        const { data: orderData, error: invokeError } = await supabase.functions.invoke('razorpay', {
          body: {
            action: "create_order",
            items: paymentItems,
            addressId: addressId ? Number(addressId) : null,
            discountCode: appliedDiscount?.code || null,
            discountAmount: discountAmount || 0,
            discountPct: appliedDiscount?.pct || 0,
            shippingFee: shippingFee || 0,
          }
        });

        if (invokeError || !orderData) {
          let detailedErr = invokeError?.message;
          if (invokeError?.context && typeof invokeError.context.json === 'function') {
            try {
              const errBody = await invokeError.context.json();
              if (errBody?.error) detailedErr = errBody.error;
            } catch (_) { }
          }
          throw new Error(detailedErr || "Failed to initiate Razorpay order.");
        }

        const { data: profile } = await supabase
          .from("users")
          .select("name, phone")
          .eq("id", activeUserId)
          .maybeSingle();

        const razorpayKey = orderData?.keyId || import.meta.env.VITE_RAZORPAY_KEY_ID || "rzp_live_TvB9CJgIVtWfIC";

        const options = {
          key: razorpayKey,
          amount: orderData.amount,
          currency: orderData.currency,
          name: "Faywalk",
          description: `Order for ${orderData.productName || 'Purchase'}`,
          order_id: orderData.orderId,
          handler: async function (response) {
            try {
              setIsProcessingPayment(true);

              // Payment completed in Razorpay popup.
              // Order verification, "Paid" status update, iCarry courier booking,
              // and customer email notifications are handled reliably and securely
              // via the server-side Razorpay webhook.
              await clearOrderedCartItems();

              if (appliedDiscount) {
                couponService.recordCouponUsage({
                  couponId: appliedDiscount.couponId,
                  couponCode: appliedDiscount.code,
                  userId: activeUserId,
                  orderId: orderData?.orderId,
                });
              }

              showToast("Payment successful! Your order has been placed.", "success");
              clearCheckoutStorage();
              setTimeout(() => {
                navigate("/profile/orders");
              }, 1500);
            } catch (err) {
              console.error("Error completing checkout:", err);
              clearCheckoutStorage();
              navigate("/profile/orders");
            }
          },
          prefill: {
            name: profile?.name || session?.user?.email?.split("@")[0] || "",
            email: session?.user?.email || "",
            contact: profile?.phone || "",
          },
          theme: {
            color: "#092c85",
          },
          modal: {
            ondismiss: function () {
              setIsProcessingPayment(false);
              showToast("Payment cancelled by user.", "warning");
            }
          }
        };

        const rzp = new window.Razorpay(options);
        rzp.open();
      }
    } catch (err) {
      showToast(err.message, "error");
      setIsProcessingPayment(false);
    }
  };

  return (
    <>
      <SEO
        title="Secure Checkout | FAYWALK"
        description="Complete your order securely on FAYWALK."
        robots="noindex, nofollow"
      />
      <TopBar />
      <Navbar onLinkClick={handleNavClick} />
      <div className="checkout-page-container">

        {/* TOAST */}
        <Toast
          message={toast.message}
          type={toast.type}
          onClose={() => setToast({ message: "", type: "" })}
        />

        <div className="checkout-main-wrap">
          {/* Main Title */}
          <h1 className="checkout-page-heading">CHECKOUT</h1>

          <div className="checkout-layout-grid">

            {/* LEFT COLUMN: Main Form & Sections */}
            <div className="checkout-content-col">

              {/* TOP: Product Details Box */}
              {checkoutItems.length > 0 && (
                <div className="checkout-products-preview-list">
                  {checkoutItems.map((item, idx) => {
                    const itemPrice = parsePrice(item.price);
                    const itemQty = Number(item.qty) || 1;
                    const itemTotal = itemPrice * itemQty;
                    const itemColor = typeof item.color === 'string' ? item.color : (item.color?.name || item.color?.hex || item.selectedColor || '');
                    const itemSize = item.size || item.selectedSize || '';
                    const colorStyle = getColorStyle(itemColor);
                    const colorLabel = getColorName(itemColor);
                    const isWhiteColor = colorStyle?.toUpperCase() === '#FFFFFF' || String(itemColor).toLowerCase() === 'white';

                    return (
                      <div key={item.id || item.productId || idx} className="checkout-product-preview-card">
                        <div className="checkout-product-thumb-wrap">
                          <img
                            src={getOriginalImageUrl(item.img || item.image || (item.images && item.images[0]) || "")}
                            alt={item.name || "Product"}
                            className="checkout-product-thumb-img"
                            onError={(e) => {
                              e.target.onerror = null;
                              e.target.src = "https://images.unsplash.com/photo-1521572267360-ee0c2909d518?auto=format&fit=crop&w=400&q=80";
                            }}
                          />
                        </div>
                        <div className="checkout-product-info">
                          <div className="checkout-product-header-row">
                            <h2 className="checkout-product-title">{item.name}</h2>
                            <div className="checkout-product-price-tag">
                              Rs. {itemTotal.toLocaleString('en-IN')}
                            </div>
                          </div>
                          <p className="checkout-product-desc">
                            {item.description || item.short_description || `${item.name} - Premium Quality Fabric & Fit`}
                          </p>

                          {/* Selected Color, Size & Qty Badges */}
                          <div className="checkout-product-badges-row">
                            {itemColor && (
                              <span className="checkout-product-badge">
                                <span className="checkout-badge-label">Color:</span>
                                <span
                                  className={`checkout-color-dot ${isWhiteColor ? 'checkout-color-dot--bordered' : ''}`}
                                  style={{ backgroundColor: colorStyle }}
                                />
                                <strong className="checkout-badge-val">{colorLabel}</strong>
                              </span>
                            )}
                            {itemSize && (
                              <span className="checkout-product-badge">
                                <span className="checkout-badge-label">Size:</span>
                                <strong className="checkout-badge-val">{itemSize}</strong>
                              </span>
                            )}
                            <span className="checkout-product-badge checkout-badge-qty">
                              <span className="checkout-badge-label">Qty:</span>
                              <strong className="checkout-badge-val">{item.isOutOfStock ? 0 : itemQty}</strong>
                            </span>
                            {item.isOutOfStock && (
                              <span className="checkout-product-badge checkout-badge-stock-out">
                                <strong className="checkout-badge-val">Out of Stock</strong>
                              </span>
                            )}
                            {item.isClamped && !item.isOutOfStock && (
                              <span className="checkout-product-badge checkout-badge-stock-warning">
                                <strong className="checkout-badge-val">Stock Limit: {item.stock} max</strong>
                              </span>
                            )}
                            {!item.isClamped && !item.isOutOfStock && item.stock != null && item.stock <= 5 && (
                              <span className="checkout-product-badge checkout-badge-stock-warning">
                                <strong className="checkout-badge-val">Only {item.stock} left</strong>
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Auth Gate on Checkout: Ask for Login ONLY here when guest is not logged in */}
              {!authChecked ? (
                <div className="checkout-login-card checkout-login-loading">
                  <span className="checkout-btn-spinner checkout-btn-spinner--dark" />
                  <span>Checking your account...</span>
                </div>
              ) : !userId ? (
                <div className="checkout-login-card">
                  <div className="checkout-login-header">
                    <div className="checkout-login-icon" aria-hidden="true">
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                        <circle cx="12" cy="7" r="4" />
                      </svg>
                    </div>
                    <div>
                      <h2 className="checkout-login-title">Login to Continue</h2>
                      <p className="checkout-login-subtitle">
                        Please sign in or verify your email to enter your delivery address and place your order.
                      </p>
                    </div>
                  </div>

                  {loginStep === "email" ? (
                    <div className="checkout-login-form">
                      <label className="checkout-login-label" htmlFor="checkout-login-email">
                        Email Address
                      </label>
                      <input
                        id="checkout-login-email"
                        type="email"
                        className={`checkout-styled-input${loginError ? " error" : ""}`}
                        placeholder="Enter your email address"
                        value={loginEmail}
                        onChange={(e) => {
                          setLoginEmail(e.target.value);
                          if (loginError) setLoginError("");
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !loginLoading) {
                            e.preventDefault();
                            handleCheckoutSendOtp();
                          }
                        }}
                        maxLength={64}
                        disabled={loginLoading || loginGoogleLoading}
                      />
                      {loginError && <span className="checkout-err-msg">{loginError}</span>}

                      <button
                        type="button"
                        className="checkout-primary-pay-btn checkout-login-submit-btn"
                        onClick={handleCheckoutSendOtp}
                        disabled={loginLoading || loginGoogleLoading}
                      >
                        {loginLoading ? (
                          <>
                            <span className="checkout-btn-spinner" />
                            Sending OTP...
                          </>
                        ) : (
                          "Send OTP"
                        )}
                      </button>

                      <div className="checkout-login-divider">
                        <span className="checkout-login-divider-line" />
                        <span className="checkout-login-divider-text">or</span>
                        <span className="checkout-login-divider-line" />
                      </div>

                      <button
                        type="button"
                        className="checkout-google-btn"
                        onClick={handleCheckoutGoogleLogin}
                        disabled={loginLoading || loginGoogleLoading}
                      >
                        <svg className="checkout-google-icon" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                          <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" />
                          <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
                          <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05" />
                          <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
                        </svg>
                        {loginGoogleLoading ? "Signing in..." : "Continue with Google"}
                      </button>
                    </div>
                  ) : (
                    <div className="checkout-login-form">
                      <p className="checkout-otp-sent-note">
                        Enter the 6-digit code sent to <strong>{loginEmail.trim()}</strong>
                      </p>

                      <div className="checkout-otp-boxes">
                        {loginOtp.map((digit, index) => (
                          <input
                            key={index}
                            ref={(el) => (otpInputRefs.current[index] = el)}
                            type="text"
                            inputMode="numeric"
                            maxLength={1}
                            className={`checkout-otp-box${loginError ? " error" : ""}`}
                            value={digit}
                            onChange={(e) => handleCheckoutOtpChange(index, e.target.value)}
                            onKeyDown={(e) => handleCheckoutOtpKeyDown(index, e)}
                            onPaste={handleCheckoutOtpPaste}
                            disabled={loginLoading}
                          />
                        ))}
                      </div>
                      {loginError && <span className="checkout-err-msg">{loginError}</span>}

                      <button
                        type="button"
                        className="checkout-primary-pay-btn checkout-login-submit-btn"
                        onClick={handleCheckoutVerifyOtp}
                        disabled={loginLoading}
                      >
                        {loginLoading ? (
                          <>
                            <span className="checkout-btn-spinner" />
                            Verifying...
                          </>
                        ) : (
                          "Verify & Continue"
                        )}
                      </button>

                      <div className="checkout-otp-actions">
                        <button
                          type="button"
                          className="checkout-otp-link-btn"
                          onClick={() => {
                            setLoginStep("email");
                            setLoginOtp(["", "", "", "", "", ""]);
                            setLoginError("");
                          }}
                          disabled={loginLoading || loginResending}
                        >
                          Change Email
                        </button>
                        <button
                          type="button"
                          className="checkout-otp-link-btn"
                          onClick={handleCheckoutResendOtp}
                          disabled={loginLoading || loginResending}
                        >
                          {loginResending ? "Resending..." : "Resend OTP"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
              /* Form */
              <form onSubmit={handleCheckoutSubmit} className="checkout-form-container" id="checkout-order-form">

                {/* Choose Delivery Address Section */}
                <div className="checkout-section-block checkout-address-section-block">
                  <h2 className="checkout-block-title">Choose Delivery Address</h2>

                  {addresses.length > 0 && (
                    <div className="checkout-address-cards-list">
                      {addresses.map((addr) => {
                        const isSelected = selectedId === addr.address_id && !isAddingNewAddress;
                        const contactPhone = addr.phone_number || addr.phone || addr.mobile;
                        const contactEmail = addr.email || form.email;
                        const fullAddressString = [
                          addr.address_line1,
                          addr.address_line2,
                          [addr.city, addr.state].filter(Boolean).join(", "),
                          addr.postal_code ? `PIN: ${addr.postal_code}` : null,
                        ].filter(Boolean).join(", ");

                        return (
                          <div
                            key={addr.address_id}
                            className={`checkout-address-card ${isSelected ? 'is-selected' : ''}`}
                            onClick={() => handleSelectAddressCard(addr)}
                          >
                            <div className="checkout-address-card-checkbox">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                readOnly
                                className="checkout-address-hidden-cb"
                              />
                              <div className={`checkout-styled-checkbox-box ${isSelected ? 'active' : ''}`}>
                                {isSelected && (
                                  <svg width="11" height="9" viewBox="0 0 11 9" fill="none">
                                    <path d="M1.5 4.5L4 7L9.5 1.5" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                                  </svg>
                                )}
                              </div>
                            </div>
                            <div className="checkout-address-card-info">
                              <div className="checkout-address-card-header">
                                <span className="checkout-address-card-name">{addr.full_name}</span>
                                {addr.is_default && (
                                  <span className="checkout-address-badge-default">DEFAULT</span>
                                )}
                              </div>
                              <div className="checkout-address-card-text">
                                {fullAddressString}
                              </div>
                              {(contactPhone || contactEmail) && (
                                <div className="checkout-address-card-contact">
                                  {contactPhone && (
                                    <span className={`checkout-address-contact-item ${!isValidIndianMobile(contactPhone) ? 'is-phone-invalid' : ''}`}>
                                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                                      </svg>
                                      <span><strong>Mobile:</strong> {contactPhone}</span>
                                      {!isValidIndianMobile(contactPhone) && (
                                        <span style={{ color: "#dc2626", fontSize: 11, fontWeight: 600, marginLeft: 6 }}>
                                          (Invalid 10-digit mobile)
                                        </span>
                                      )}
                                    </span>
                                  )}
                                  {contactEmail && (
                                    <span className="checkout-address-contact-item">
                                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <rect width="20" height="16" x="2" y="4" rx="2" />
                                        <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                                      </svg>
                                      <span><strong>Email:</strong> {contactEmail}</span>
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Add New Address Toggle button if addresses exist */}
                  {addresses.length > 0 && (
                    <button
                      type="button"
                      className="checkout-add-address-trigger"
                      onClick={() => {
                        setIsAddingNewAddress(prev => !prev);
                        if (!isAddingNewAddress) {
                          setSelectedId(null);
                          setForm({
                            ...emptyForm,
                            email: form.email,
                          });
                          setErrors({});
                        }
                      }}
                    >
                      <span className="plus-sign">{isAddingNewAddress ? "✕" : "+"}</span>
                      <span>{isAddingNewAddress ? "Cancel New Address" : "Add New Address"}</span>
                    </button>
                  )}

                  {/* New Address Input Form (Visible when Add New Address is clicked OR when no saved addresses exist) */}
                  {(isAddingNewAddress || addresses.length === 0) && (
                    <div className="checkout-new-address-form-box">
                      <div className="checkout-fields-row">
                        <div className="checkout-input-wrap flex-1">
                          <input
                            type="text"
                            name="firstName"
                            placeholder="First name"
                            value={form.firstName}
                            onChange={handleChange}
                            className={`checkout-styled-input ${errors.firstName ? "error" : ""}`}
                          />
                          {errors.firstName && <span className="checkout-err-msg">{errors.firstName}</span>}
                        </div>
                        <div className="checkout-input-wrap flex-1">
                          <input
                            type="text"
                            name="lastName"
                            placeholder="Last name"
                            value={form.lastName}
                            onChange={handleChange}
                            className={`checkout-styled-input ${errors.lastName ? "error" : ""}`}
                          />
                          {errors.lastName && <span className="checkout-err-msg">{errors.lastName}</span>}
                        </div>
                      </div>

                      <div className="checkout-input-wrap">
                        <input
                          type="text"
                          name="flat"
                          placeholder="Address (House/Flat No, Building)"
                          value={form.flat}
                          onChange={handleChange}
                          className={`checkout-styled-input ${errors.flat ? "error" : ""}`}
                        />
                        {errors.flat && <span className="checkout-err-msg">{errors.flat}</span>}
                      </div>

                      <div className="checkout-input-wrap">
                        <input
                          type="text"
                          name="area"
                          placeholder="Area, Street, Sector (optional)"
                          value={form.area}
                          onChange={handleChange}
                          className="checkout-styled-input"
                        />
                      </div>

                      <div className="checkout-fields-row tertiary">
                        <div className="checkout-input-wrap city-field">
                          <input
                            type="text"
                            name="city"
                            placeholder="City"
                            value={form.city}
                            onChange={handleChange}
                            className="checkout-styled-input"
                          />
                        </div>
                        <div className="checkout-input-wrap state-field">
                          <select
                            name="state"
                            value={form.state}
                            onChange={handleChange}
                            className="checkout-styled-input checkout-select-input"
                          >
                            {indianStates.map((s) => <option key={s}>{s}</option>)}
                          </select>
                        </div>
                        <div className="checkout-input-wrap pin-field">
                          <input
                            type="text"
                            name="pinCode"
                            placeholder="PIN code"
                            value={form.pinCode}
                            onChange={handleChange}
                            maxLength={6}
                            className={`checkout-styled-input ${errors.pinCode || pinStateError ? "error" : ""}`}
                          />
                          {pincodeChecking && (
                            <span className="checkout-pin-checking-text">Checking PIN...</span>
                          )}
                          {(errors.pinCode || pinStateError) && (
                            <span className="checkout-err-msg">{errors.pinCode || pinStateError}</span>
                          )}
                        </div>
                      </div>

                      <div className="checkout-input-wrap">
                        <input
                          type="tel"
                          inputMode="numeric"
                          maxLength={10}
                          name="mobile"
                          placeholder="10-digit Mobile number (e.g. 9876543210)"
                          value={form.mobile}
                          onChange={handleChange}
                          className={`checkout-styled-input ${errors.mobile ? "error" : ""}`}
                        />
                        {errors.mobile && <span className="checkout-err-msg">{errors.mobile}</span>}
                      </div>
                    </div>
                  )}
                </div>


                {/* 4. Payment Section */}
                <div className="checkout-section-block checkout-payment-section-block">
                  <h2 className="checkout-block-title">Payment</h2>
                  <p className="checkout-block-subtitle">All transactions are secure and encrypted.</p>

                  <div className="checkout-payment-box-group">
                    {/* Option 1: Razorpay */}
                    <div className={`checkout-payment-option-row ${paymentMethod === 'RAZORPAY' ? 'is-active' : ''}`}>
                      <label className="checkout-payment-option-header" onClick={() => setPaymentMethod('RAZORPAY')}>
                        <div className="checkout-radio-label-left">
                          <input
                            type="radio"
                            name="paymentMethod"
                            checked={paymentMethod === 'RAZORPAY'}
                            onChange={() => setPaymentMethod('RAZORPAY')}
                            className="checkout-native-radio"
                          />
                          <span className="checkout-payment-label-text">
                            Razorpay Secure (UPI, Cards, Int'l Cards, Wallets)
                          </span>
                        </div>
                        <div className="checkout-payment-icons-row">
                          <img src={UpiIcon} alt="UPI" className="payment-badge-img" />
                          <img src={VisaIcon} alt="Visa" className="payment-badge-img" />
                          <img src={MastercardIcon} alt="Mastercard" className="payment-badge-img" />
                          <PaymentMorePopup count="+18" />
                        </div>
                      </label>

                      {paymentMethod === 'RAZORPAY' && (
                        <div className="checkout-payment-redirect-content">
                          <div className="payment-card-icon-box">
                            <svg width="48" height="36" viewBox="0 0 48 36" fill="none">
                              <rect x="1" y="1" width="46" height="34" rx="4" stroke="#444" strokeWidth="2" fill="none" />
                              <line x1="1" y1="11" x2="47" y2="11" stroke="#444" strokeWidth="2" />
                            </svg>
                          </div>
                          <p className="payment-redirect-notice-text">
                            You'll be redirected to Razorpay Secure (UPI, Cards, Int'l Cards, Wallets) to complete your purchase.
                          </p>
                        </div>
                      )}
                    </div>

                    {/* Option 2: Cash on Delivery */}
                    <div className={`checkout-payment-option-row ${paymentMethod === 'COD' ? 'is-active' : ''}`}>
                      <label
                        className={`checkout-payment-option-header ${!isCODAvailable ? 'is-disabled' : ''}`}
                        onClick={() => isCODAvailable && setPaymentMethod('COD')}
                      >
                        <div className="checkout-radio-label-left">
                          <input
                            type="radio"
                            name="paymentMethod"
                            checked={paymentMethod === 'COD'}
                            onChange={() => isCODAvailable && setPaymentMethod('COD')}
                            disabled={!isCODAvailable}
                            className="checkout-native-radio"
                          />
                          <span className="checkout-payment-label-text">Cash on Delivery (COD)</span>
                        </div>
                        {!isCODAvailable && (
                          <span className="checkout-badge-unavailable">
                            {pincodeServiceable === false ? "PINCODE NOT SERVICEABLE" : "COD NOT AVAILABLE"}
                          </span>
                        )}
                      </label>
                      {paymentMethod === 'COD' && (
                        <div className="checkout-payment-redirect-content">
                          <p className="payment-redirect-notice-text">Pay with cash upon delivery.</p>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Pay Now Button */}
                <div className="checkout-action-wrap">
                  {checkoutItems.some(item => item.isOutOfStock) && (
                    <div className="checkout-stock-error-banner">
                      One or more items in your order are out of stock. Please remove them to proceed.
                    </div>
                  )}
                  <button
                    type="submit"
                    form="checkout-order-form"
                    className="checkout-primary-pay-btn"
                    disabled={isProcessingPayment || !ratesLoaded || checkoutItems.some(item => item.isOutOfStock) || totalQuantity === 0}
                  >
                    {isProcessingPayment ? (
                      <>
                        <span className="checkout-btn-spinner" />
                        Processing...
                      </>
                    ) : (paymentMethod === "COD" ? "Place order" : "Pay now")}
                  </button>
                </div>

              </form>
              )}
            </div>

            {/* RIGHT COLUMN: Billing Summary Box */}
            <div className="checkout-sidebar-col">
              <div className="checkout-billing-summary-panel">
                <h3 className="checkout-billing-title">Billing</h3>

                <div className="checkout-billing-details-list">
                  <div className="checkout-billing-line">
                    <span className="billing-key">Price:</span>
                    <span className="billing-val">
                      {totalQuantity > 1
                        ? `${totalQuantity} * ₹${primaryItemPrice.toFixed(2)}`
                        : `₹${primaryItemPrice.toFixed(2)}`}
                    </span>
                  </div>

                  <div className="checkout-billing-line">
                    <span className="billing-key">Subtotal</span>
                    <span className="billing-val">₹{subtotal.toFixed(2)}</span>
                  </div>

                  {appliedDiscount && (
                    <div className="checkout-billing-line discount-highlight">
                      <span className="billing-key discount-applied-key">
                        <span>
                          Discount ({appliedDiscount.code}
                          {appliedDiscount.categoryName ? ` • ${appliedDiscount.categoryName}` : ""})
                        </span>
                        <button
                          type="button"
                          onClick={handleRemoveDiscount}
                          className="checkout-remove-discount-btn"
                          title="Remove coupon"
                        >
                          ✕
                        </button>
                      </span>
                      <span className="billing-val">-₹{discountAmount.toFixed(2)}</span>
                    </div>
                  )}

                  <div className="checkout-billing-line gst-line">
                    <span className="billing-key">GST (3% Incl.)</span>
                    <span className="billing-val">₹{gstIncluded}</span>
                  </div>

                  <div className="checkout-billing-line">
                    <span className="billing-key">Shipping</span>
                    <span className="billing-val shipping-status-text">
                      {isAddressServiceable
                        ? (shippingFee === 0 ? "Free" : `₹${shippingFee.toFixed(2)}`)
                        : "Enter shipping address"}
                    </span>
                  </div>
                </div>

                {/* Active Coupons List (One by One, Minimal) */}
                {activeCoupons.length > 0 && (
                  <div className="checkout-coupons-list-wrap">
                    <div className="checkout-coupons-list-header">
                      <span className="checkout-coupons-list-title">Available Coupons</span>
                    </div>
                    <div className="checkout-coupons-items">
                      {activeCoupons.map((c) => {
                        const isApplied = appliedDiscount?.code?.toUpperCase() === c.code?.toUpperCase();
                        const discountText =
                          c.discount_type === "percentage"
                            ? `${c.discount_value}% OFF`
                            : `₹${c.discount_value} OFF`;
                        const minText = c.min_order_amount > 0 ? ` on ₹${c.min_order_amount}+` : "";
                        const catName =
                          c.categories?.name ||
                          (c.category_id && categories?.find((cat) => String(cat.category_id || cat.id) === String(c.category_id))?.name) ||
                          null;
                        const subName = c.subcategories?.name || null;
                        const categoryScope = subName ? `${catName ? catName + " > " : ""}${subName}` : catName;

                        return (
                          <div key={c.code} className="checkout-coupon-item">
                            <div className="checkout-coupon-item-left">
                              <div className="checkout-coupon-item-top">
                                <span className="checkout-coupon-item-code">{c.code}</span>
                                <span className="checkout-coupon-item-badge">{discountText}{minText}</span>
                                {categoryScope && (
                                  <span className="checkout-coupon-item-cat-badge">
                                    Only for {categoryScope}
                                  </span>
                                )}
                              </div>
                              <span className="checkout-coupon-item-desc">
                                {c.description || (c.min_order_amount > 0 ? `Valid on orders above ₹${c.min_order_amount}` : "Special discount on your order")}
                              </span>
                            </div>

                            <div className="checkout-coupon-item-right">
                              {isApplied ? (
                                <span className="checkout-coupon-applied-tag">Applied ✓</span>
                              ) : (
                                <button
                                  type="button"
                                  className="checkout-coupon-apply-action-btn"
                                  onClick={() => handleCouponBadgeClick(c.code)}
                                >
                                  Apply
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Discount Code Input */}
                <div className="checkout-inline-discount-wrap">
                  <div className="checkout-discount-input-wrap">
                    <input
                      type="text"
                      placeholder={appliedDiscount ? `Coupon applied: ${appliedDiscount.code}` : "Discount code"}
                      value={appliedDiscount ? appliedDiscount.code : discountInput}
                      onChange={(e) => setDiscountInput(e.target.value)}
                      disabled={Boolean(appliedDiscount)}
                      className="checkout-styled-input checkout-discount-input"
                    />
                    {appliedDiscount && (
                      <button
                        type="button"
                        onClick={handleRemoveDiscount}
                        className="checkout-discount-field-clear-icon"
                        title="Remove coupon"
                        aria-label="Remove coupon"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleApplyDiscount()}
                    disabled={Boolean(appliedDiscount)}
                    className="checkout-discount-apply-btn"
                  >
                    {appliedDiscount ? "Applied" : "Apply"}
                  </button>
                </div>

                <div className="checkout-billing-divider-line" />

                <div className="checkout-billing-grand-total">
                  <span className="grand-total-label">Total</span>
                  <div className="grand-total-amount-wrap">
                    <span className="currency-label">INR</span>
                    {appliedDiscount && discountAmount > 0 && (
                      <span className="grand-total-cut" title="Original total before coupon">
                        ₹{(subtotal + shippingFee + platformFee).toFixed(2)}
                      </span>
                    )}
                    <span className="grand-total-val">₹{grandTotal.toFixed(2)}</span>
                  </div>
                </div>
              </div>
            </div>

          </div>
        </div>
      </div>
      <Footer />
    </>
  );
}
