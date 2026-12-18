import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Split, PlusCircle, Trash2, Save, RefreshCw, Calculator, ChevronDown, ChevronUp, Receipt, X,
  Users, UserPlus, Check, AlertCircle, Pencil, ArrowRight, ArrowRightLeft,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { useWalletCategory } from '../../contexts/WalletCategoryContext';
import { ChipSelect } from '../../components/ChipSelect';
import { useEntryHints } from '../../lib/entryHints';
import { queryClient, queryKeys } from '../../lib/queryClient';
import { toast } from 'sonner';
import {
  BillItem, BillPerson, ModifierType, Modifiers, calculateSettlement, calculateSplit, expandItems, shareAsExpense,
} from './calculate';

/**
 * Split bill editor, used for both a new bill (`bill` undefined) and editing.
 *
 * Flow: 1. type every line of the receipt, 2. list the people, 3. tap an item
 * and pick who had it. An item picked by several people is shared equally.
 * Saving writes one split_bill_details row per (person, item share) — the same
 * format as before, so old bills and the mobile app keep working.
 *
 * Optionally each item has a payer ("Paid by"), for when one or more people
 * paid out of their own pocket. The "Who pays whom" card then shows each
 * person's balance (paid − share) and who pays whom: everyone pays the person
 * who paid for their items directly, two-way debts offset (calculateSettlement). The payer
 * is saved in split_bill_details.paid_by (by name, on every row of the item).
 */

const newId = () => crypto.randomUUID();
type ItemDraft = { name: string; qty: number; price: number };
const emptyDraft = (): ItemDraft => ({ name: '', qty: 1, price: 0 });

const formatIDR = (num: number) =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(Math.round(num));

const digitsOnly = (value: string) => Number(value.replace(/[^0-9]/g, ''));
const initials = (name: string) => name.trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();

// Avatar colours, picked by position so each person keeps the same colour
const PERSON_COLORS = ['#059669', '#3b82f6', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4', '#ef4444', '#64748b'];

type ModifierKey = 'discount' | 'tax' | 'service' | 'delivery' | 'admin';
const MODIFIERS: { key: ModifierKey; label: string; percent: boolean }[] = [
  { key: 'tax', label: 'Tax (PB1)', percent: true },
  { key: 'service', label: 'Service', percent: true },
  { key: 'discount', label: 'Discount', percent: true },
  { key: 'delivery', label: 'Delivery Fee', percent: false },
  { key: 'admin', label: 'Admin Fee', percent: false },
];

// Which person in a split bill is you (by name), remembered for the next bill
const ME_KEY = 'splitBillMe';
const todayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export interface SplitBillFormProps {
  /** Existing bill to edit; omit for a new bill */
  bill?: any;
  initialItems?: BillItem[];
  initialPeople?: BillPerson[];
  onClose: () => void;
}

export function SplitBillForm({ bill, initialItems, initialPeople, onClose }: SplitBillFormProps) {
  const { user } = useAuth();
  const isEdit = !!bill;

  const [title, setTitle] = useState<string>(bill?.title ?? 'New Split Bill');
  const [items, setItems] = useState<BillItem[]>(initialItems ?? []);
  const [people, setPeople] = useState<BillPerson[]>(initialPeople ?? []);
  // Item whose "who had this" picker is open
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [newPersonName, setNewPersonName] = useState('');
  const [recentNames, setRecentNames] = useState<string[]>([]);
  const [expandedPeople, setExpandedPeople] = useState<string[]>([]);
  // People (who pay) whose transfer details are open
  const [openPayers, setOpenPayers] = useState<string[]>([]);

  const [taxType, setTaxType] = useState<ModifierType>(bill?.tax_type ?? 'percentage');
  const [taxValue, setTaxValue] = useState<number>(bill?.tax_value ?? 0);
  const [serviceType, setServiceType] = useState<ModifierType>(bill?.service_type ?? 'percentage');
  const [serviceValue, setServiceValue] = useState<number>(bill?.service_value ?? 0);
  const [discountType, setDiscountType] = useState<ModifierType>(bill?.discount_type ?? 'percentage');
  const [discountValue, setDiscountValue] = useState<number>(bill?.discount_value ?? 0);
  const [deliveryFee, setDeliveryFee] = useState<number>(bill?.delivery_fee ?? 0);
  const [adminFee, setAdminFee] = useState<number>(bill?.admin_fee ?? 0);

  const [isSaving, setIsSaving] = useState(false);

  // ── My expense: your share recorded as an expense (transactions.split_bill_id) ──
  const { wallets, categories, addWallet, addCategory } = useWalletCategory();
  const [expenseOpen, setExpenseOpen] = useState(false);
  const hints = useEntryHints(expenseOpen);
  const [linkedExpense, setLinkedExpense] = useState<{ id: string; amount: number; wallet_id: string | null; category_id: string | null; date: string } | null>(null);
  const [me, setMe] = useState('');
  const [expWalletId, setExpWalletId] = useState('');
  const [expCategoryId, setExpCategoryId] = useState('');
  const [expDate, setExpDate] = useState(todayLocal);

  useEffect(() => {
    if (!bill?.id) return;
    let cancelled = false;
    supabase.from('transactions').select('id, amount, wallet_id, category_id, date').eq('split_bill_id', bill.id).maybeSingle()
      .then(({ data }) => {
        if (cancelled || !data) return;
        setLinkedExpense(data);
        setExpWalletId(data.wallet_id ?? '');
        setExpCategoryId(data.category_id ?? '');
        setExpDate(data.date);
      });
    return () => { cancelled = true; };
  }, [bill?.id]);

  // "I am" follows the people list: picks you by your remembered name, clears when you are removed
  useEffect(() => {
    if (me && people.some(p => p.name === me)) return;
    const saved = localStorage.getItem(ME_KEY)?.toLowerCase();
    setMe(people.find(p => p.name.toLowerCase() === saved)?.name ?? '');
  }, [people, me]);

  // A new expense starts with the wallet you used last
  useEffect(() => {
    if (expenseOpen && !expWalletId && hints.lastWalletId) setExpWalletId(hints.lastWalletId);
  }, [expenseOpen, expWalletId, hints.lastWalletId]);

  // Entry row of Tax, Service & Fees
  const [modKey, setModKey] = useState<ModifierKey>('tax');
  const [modType, setModType] = useState<ModifierType>(bill?.tax_type ?? 'percentage');
  const [modValue, setModValue] = useState<number>(bill?.tax_value ?? 0);

  // Entry row for a new item (always at the bottom of the list)
  const [draft, setDraft] = useState<ItemDraft>(emptyDraft);
  const draftNameRef = useRef<HTMLInputElement>(null);
  // Inline edit of an existing item
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ItemDraft>(emptyDraft);

  // Names removed from "Recent" (this browser only; same as the mobile app,
  // which keeps its own list on the phone). Old bills keep the name.
  const hiddenKey = `split_hidden_recent_${user?.id}`;
  const readHidden = (): Set<string> => {
    try { return new Set(JSON.parse(localStorage.getItem(hiddenKey) ?? '[]') as string[]); } catch { return new Set(); }
  };
  const removeRecentName = (name: string) => {
    setRecentNames(prev => prev.filter(n => n !== name));
    try {
      localStorage.setItem(hiddenKey, JSON.stringify([...readHidden().add(name.trim().toLowerCase())]));
    } catch {
      // storage blocked: hidden until the page is reloaded
    }
  };

  // Name suggestions: people from your recent split bills, most frequent first
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    (async () => {
      const { data: bills } = await supabase
        .from('split_bills').select('id').eq('user_id', user.id)
        .order('created_at', { ascending: false }).limit(20);
      const ids = (bills ?? []).map(b => b.id);
      if (ids.length === 0) return;
      const { data: rows } = await supabase.from('split_bill_details').select('person_name').in('split_bill_id', ids);
      const hidden = readHidden();
      const count = new Map<string, { name: string; n: number }>();
      for (const r of rows ?? []) {
        const name = (r.person_name ?? '').trim();
        if (!name || name === 'Unknown' || name === 'Unassigned') continue;
        const key = name.toLowerCase();
        if (hidden.has(key)) continue;
        const entry = count.get(key) ?? { name, n: 0 };
        entry.n++;
        count.set(key, entry);
      }
      if (!cancelled) setRecentNames([...count.values()].sort((a, b) => b.n - a.n).map(e => e.name).slice(0, 12));
    })();
    return () => { cancelled = true; };
  }, [user]);

  const modifiers: Modifiers = { taxType, taxValue, serviceType, serviceValue, discountType, discountValue, deliveryFee, adminFee };
  const rows = useMemo(() => expandItems(items, people), [items, people]);
  const calculations = useMemo(
    () => calculateSplit(rows, modifiers),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, taxType, taxValue, serviceType, serviceValue, discountType, discountValue, deliveryFee, adminFee]
  );

  // ── Tax, Service & Fees ──
  const modifierState: Record<ModifierKey, { type: ModifierType; value: number; setType?: (t: ModifierType) => void; setValue: (v: number) => void }> = {
    tax: { type: taxType, value: taxValue, setType: setTaxType, setValue: setTaxValue },
    service: { type: serviceType, value: serviceValue, setType: setServiceType, setValue: setServiceValue },
    discount: { type: discountType, value: discountValue, setType: setDiscountType, setValue: setDiscountValue },
    delivery: { type: 'nominal', value: deliveryFee, setValue: setDeliveryFee },
    admin: { type: 'nominal', value: adminFee, setValue: setAdminFee },
  };
  const modifierNominal: Record<ModifierKey, number> = {
    tax: calculations.taxNominal, service: calculations.serviceNominal, discount: calculations.discountNominal,
    delivery: deliveryFee, admin: adminFee,
  };
  const appliedModifiers = MODIFIERS.filter(m => modifierState[m.key].value > 0);
  const modMeta = MODIFIERS.find(m => m.key === modKey)!;
  /** Load a charge into the entry row (its current values, to change them) */
  const pickModifier = (key: ModifierKey) => {
    setModKey(key);
    setModType(modifierState[key].type);
    setModValue(modifierState[key].value);
  };
  const applyModifier = () => {
    const m = modifierState[modKey];
    m.setType?.(modMeta.percent ? modType : 'nominal');
    m.setValue(modValue);
  };

  const myShare = me ? shareAsExpense(calculations.calculatedItems, me) : null;

  const settlement = useMemo(() => calculateSettlement(calculations.calculatedItems), [calculations]);
  // Transfers are sorted by who pays; one card per person who pays
  const transferGroups = settlement.transfers.reduce<{ from: string; total: number; transfers: typeof settlement.transfers }[]>((groups, t) => {
    const last = groups[groups.length - 1];
    if (last?.from === t.from) { last.transfers.push(t); last.total += t.amount; }
    else groups.push({ from: t.from, total: t.amount, transfers: [t] });
    return groups;
  }, []);
  const allPayersOpen = transferGroups.length > 0 && transferGroups.every(g => openPayers.includes(g.from));

  const pricedItems = items.filter(i => (i.price || 0) * (i.qty || 1) > 0);
  const unassignedItems = pricedItems.filter(i => i.assignees.length === 0);
  const hasPayers = pricedItems.some(i => i.paidBy);
  const itemsWithoutPayer = pricedItems.filter(i => !i.paidBy);
  const colorOf = (personId: string) => PERSON_COLORS[Math.max(0, people.findIndex(p => p.id === personId)) % PERSON_COLORS.length];
  const personById = useMemo(() => new Map(people.map(p => [p.id, p])), [people]);

  // ── Items ──
  const updateItem = (id: string, patch: Partial<BillItem>) =>
    setItems(prev => prev.map(i => (i.id === id ? { ...i, ...patch } : i)));
  const draftHasContent = !!draft.name.trim() || draft.price > 0;
  const commitDraft = () => {
    if (!draftHasContent) return;
    if (!draft.price) { toast.error('Enter the price of the item'); return; }
    const id = newId();
    setItems(prev => [...prev, { id, name: draft.name.trim(), qty: draft.qty || 1, price: draft.price, assignees: [] }]);
    // Open the new item's picker so its people can be tapped right away
    if (people.length > 0) setExpandedItemId(id);
    setDraft(emptyDraft());
    draftNameRef.current?.focus();
  };
  const startEdit = (item: BillItem) => {
    setEditingId(item.id);
    setExpandedItemId(null);
    setEditDraft({ name: item.name, qty: item.qty || 1, price: item.price });
  };
  const saveEdit = () => {
    if (!editingId) return;
    if (!editDraft.price) { toast.error('Enter the price of the item'); return; }
    updateItem(editingId, { name: editDraft.name.trim(), qty: editDraft.qty || 1, price: editDraft.price });
    setEditingId(null);
  };
  const removeItem = (id: string) => {
    setItems(prev => prev.filter(i => i.id !== id));
    setEditingId(current => (current === id ? null : current));
    setExpandedItemId(current => (current === id ? null : current));
  };

  // ── People ──
  const addPerson = (rawName: string) => {
    const name = rawName.trim();
    if (!name) return;
    if (people.some(p => p.name.toLowerCase() === name.toLowerCase())) {
      toast.error(`${name} is already on the list`);
      return;
    }
    const person = { id: newId(), name };
    setPeople(prev => [...prev, person]);
    setNewPersonName('');
  };
  const removePerson = (id: string) => {
    setPeople(prev => prev.filter(p => p.id !== id));
    setItems(prev => prev.map(i => ({
      ...i,
      assignees: i.assignees.filter(a => a !== id),
      paidBy: i.paidBy === id ? undefined : i.paidBy,
    })));
  };
  const suggestions = recentNames.filter(n => !people.some(p => p.name.toLowerCase() === n.toLowerCase()));

  // ── Assignment ──
  const toggleAssignee = (itemId: string, personId: string) =>
    setItems(prev => prev.map(i => {
      if (i.id !== itemId) return i;
      const has = i.assignees.includes(personId);
      return { ...i, assignees: has ? i.assignees.filter(a => a !== personId) : [...i.assignees, personId] };
    }));
  const assignEveryone = (itemId: string) =>
    setItems(prev => prev.map(i => {
      if (i.id !== itemId) return i;
      const everyone = people.every(p => i.assignees.includes(p.id));
      return { ...i, assignees: everyone ? [] : people.map(p => p.id) };
    }));
  const itemsOf = (personId: string) => pricedItems.filter(i => i.assignees.includes(personId)).length;

  // ── Who paid ──
  const setPayer = (itemId: string, personId: string) => updateItem(itemId, { paidBy: personId || undefined });
  /** Give every item that has no payer yet this payer */
  const setPayerForRest = (personId: string) => {
    if (!personId) return;
    setItems(prev => prev.map(i => (i.paidBy ? i : { ...i, paidBy: personId })));
  };

  // ── Save ──
  /** Validate and save the bill; returns its id, or null when it was not saved */
  const saveBill = async (): Promise<string | null> => {
    if (!user) return null;
    if (editingId) {
      toast.error('Finish editing the item first (press Enter or ✓).');
      return null;
    }
    if (draftHasContent) {
      toast.error('Press Enter to add the item you are typing, or clear it.');
      return null;
    }
    const mod = modifierState[modKey];
    if (modValue !== mod.value || (modMeta.percent && modValue > 0 && modType !== mod.type)) {
      toast.error(`Press Apply to use the ${modMeta.label} you typed, or clear it.`);
      return null;
    }
    if (pricedItems.length === 0) {
      toast.error('Add at least one item with a valid price.');
      return null;
    }
    if (unassignedItems.length > 0) {
      toast.error(`${unassignedItems.length} item${unassignedItems.length > 1 ? 's are' : ' is'} not assigned to anyone yet.`);
      return null;
    }

    setIsSaving(true);
    try {
      const header = {
        title,
        total_subtotal: calculations.totalSubtotal,
        tax_type: taxType,
        tax_value: taxValue,
        service_type: serviceType,
        service_value: serviceValue,
        discount_type: discountType,
        discount_value: discountValue,
        delivery_fee: deliveryFee,
        admin_fee: adminFee,
        grand_total: calculations.targetGrandTotal,
      };

      let billId: string;
      if (isEdit) {
        const { error } = await supabase.from('split_bills').update(header).eq('id', bill.id);
        if (error) throw error;
        billId = bill.id;
        // Replace the old rows
        await supabase.from('split_bill_details').delete().eq('split_bill_id', bill.id);
      } else {
        const { data, error } = await supabase.from('split_bills').insert({ ...header, user_id: user.id }).select().single();
        if (error) throw error;
        billId = data.id;
      }

      const detailPayloads = calculations.calculatedItems.map(item => ({
        split_bill_id: billId,
        person_name: item.personName.trim() || 'Unknown',
        item_name: item.itemName.trim() || 'Item',
        original_price: item.price, // this person's share of the item total
        weight_percentage: item.weightPercentage,
        tax_amount: item.itemTax,
        service_amount: item.itemService,
        discount_amount: item.itemDiscount,
        delivery_amount: item.itemDelivery,
        admin_amount: item.itemAdmin,
        final_price: item.finalPrice,
        paid_by: item.paidBy || null,
      }));
      const { error: detailErr } = await supabase.from('split_bill_details').insert(detailPayloads);
      if (detailErr) throw detailErr;

      return billId;
    } catch (err: any) {
      toast.error('Error saving: ' + err.message);
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = async () => {
    if (await saveBill()) {
      toast.success(isEdit ? 'Split Bill updated successfully!' : 'Split Bill saved successfully!');
      onClose();
    }
  };

  /** Save the bill, then create or update the expense with your share of it */
  const recordExpense = async () => {
    if (!user) return;
    if (!me) { toast.error('Pick which person is you.'); return; }
    if (!expWalletId) { toast.error('Pick the wallet of the expense.'); return; }
    const share = shareAsExpense(calculations.calculatedItems, me);
    if (share.amount <= 0) { toast.error(`${me} has no items to record.`); return; }

    const billId = await saveBill();
    if (!billId) return;
    setIsSaving(true);
    try {
      const header = {
        type: 'expense' as const,
        amount: share.amount,
        description: title.trim() || 'Split bill',
        wallet_id: expWalletId,
        category_id: expCategoryId || null,
        date: expDate,
        split_bill_id: billId,
      };
      let txId: string;
      if (linkedExpense) {
        const { error } = await supabase.from('transactions').update(header).eq('id', linkedExpense.id);
        if (error) throw error;
        txId = linkedExpense.id;
        const { error: delErr } = await supabase.from('transaction_details').delete().eq('transaction_id', txId);
        if (delErr) throw delErr;
      } else {
        const { data, error } = await supabase.from('transactions')
          .insert({ ...header, user_id: user.id, category: '' }).select('id').single();
        if (error) throw error;
        txId = data.id;
      }
      const { error: detErr } = await supabase.from('transaction_details')
        .insert(share.lines.map(l => ({ transaction_id: txId, name: l.name, amount: l.amount })));
      if (detErr) throw detErr;

      localStorage.setItem(ME_KEY, me);
      queryClient.invalidateQueries({ queryKey: queryKeys.transactions(user.id) });
      toast.success(linkedExpense ? 'Bill saved and your expense updated.' : `Bill saved and ${formatIDR(share.amount)} recorded as your expense.`);
      onClose();
    } catch (err: any) {
      toast.error('Bill saved, but the expense failed: ' + err.message);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-6 max-w-7xl mx-auto animate-in fade-in slide-in-from-bottom-4 duration-500 pb-10">

      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div className="w-full md:w-auto">
          <button onClick={onClose} className="mb-4 flex items-center gap-2 text-sm font-bold text-muted-foreground hover:text-foreground transition-colors">
            <X size={16} /> Cancel
          </button>
          <div className="flex items-center gap-3">
            <div className="p-3 bg-primary/10 rounded-2xl border border-primary/20">
              <Split className="text-primary" size={24} />
            </div>
            <div className="flex flex-col gap-1 w-full max-w-sm">
              <label htmlFor="bill-title" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground ml-1">Bill Title</label>
              <input
                id="bill-title"
                type="text" value={title} onChange={e => setTitle(e.target.value)}
                className="w-full bg-field border border-border/50 rounded-2xl py-2 px-4 font-bold outline-none focus:ring-2 ring-primary/20 transition-all placeholder:opacity-50"
                placeholder="e.g. Dinner with Friends"
              />
            </div>
          </div>
        </div>
        <button
          onClick={handleSave}
          disabled={isSaving || pricedItems.length === 0}
          className="w-full md:w-auto flex items-center justify-center gap-2 px-6 py-3 bg-primary hover:bg-primary/90 active:bg-primary/80 text-primary-foreground rounded-xl shadow-lg shadow-primary/20 transition-all font-bold group disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isSaving ? <RefreshCw className="animate-spin" size={18} /> : <Save size={18} className="group-hover:-translate-y-0.5 transition-transform" />}
          {isSaving ? 'Saving...' : isEdit ? 'Update Bill' : 'Save Split Bill'}
        </button>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">

        {/* LEFT COLUMN: Editor */}
        <div className="xl:col-span-8 flex flex-col gap-6">

          {/* Items & who had what — one list */}
          <div className="bg-card rounded-2xl border border-border shadow-sm overflow-hidden">
            <div className="p-4 border-b border-border bg-accent/30 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="font-bold text-sm flex items-center gap-1.5"><Receipt size={14} /> Items & who had what</h3>
                <p className="text-[11px] text-muted-foreground">Type the items from the receipt, add the people, then tap each item to pick who had it.</p>
              </div>
              {unassignedItems.length > 0 && people.length > 0 && (
                <span className="flex items-center gap-1 text-[11px] font-bold text-amber-600 bg-amber-500/10 px-2 py-1 rounded-full shrink-0">
                  <AlertCircle size={12} /> {unassignedItems.length} not assigned
                </span>
              )}
            </div>

            {/* People: pick who you are ticking for, add or remove people */}
            <div className="px-4 py-3 border-b border-border space-y-2.5">
              <div className="flex items-center gap-2 flex-wrap">
                {people.map(p => (
                  <span key={p.id} className="flex items-center rounded-full border border-border bg-card">
                    <span className="flex items-center gap-2 pl-1 pr-2 py-1" title={`${p.name} has ${itemsOf(p.id)} item(s)`}>
                      <span
                        className="size-6 rounded-full text-[10px] font-black flex items-center justify-center text-white"
                        style={{ backgroundColor: colorOf(p.id) }}
                      >
                        {initials(p.name)}
                      </span>
                      <span className="text-sm font-bold">{p.name}</span>
                      <span className="text-[10px] font-black rounded-full px-1.5 bg-accent text-muted-foreground">{itemsOf(p.id)}</span>
                    </span>
                    <button
                      type="button" onClick={() => removePerson(p.id)} aria-label={`Remove ${p.name}`}
                      className="pr-2 text-muted-foreground hover:text-red-500"
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
                <form onSubmit={e => { e.preventDefault(); addPerson(newPersonName); }} className="flex items-center">
                  <div className="relative">
                    <UserPlus size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                    <input
                      type="text" value={newPersonName} onChange={e => setNewPersonName(e.target.value)}
                      placeholder="Add person" aria-label="New person name"
                      className="w-36 bg-field rounded-full py-1.5 pl-8 pr-3 text-sm font-bold outline-none focus:ring-2 ring-primary/20 placeholder:font-medium placeholder:text-muted-foreground/60"
                    />
                  </div>
                </form>
              </div>

              {suggestions.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[10px] font-black uppercase tracking-wider text-muted-foreground mr-1">Recent</span>
                  {suggestions.map(name => (
                    <span
                      key={name}
                      className="flex items-center rounded-full border border-dashed border-border text-xs font-bold text-muted-foreground hover:border-primary/40 transition-colors"
                    >
                      <button
                        type="button" onClick={() => addPerson(name)}
                        className="flex items-center gap-1 pl-2.5 pr-1 py-1 rounded-l-full hover:text-primary hover:bg-primary/5 transition-colors"
                      >
                        <PlusCircle size={11} /> {name}
                      </button>
                      <button
                        type="button" onClick={() => removeRecentName(name)}
                        aria-label={`Remove ${name} from recent`} title="Remove from recent"
                        className="pl-0.5 pr-2 py-1 rounded-r-full hover:text-rose-600 hover:bg-rose-500/10 transition-colors"
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {people.length > 0 && items.length > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  Tap an item, then pick who had it. Items shared by several people are split equally.
                </p>
              )}
            </div>

            {/* Items */}
            {items.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">No items yet. Type the first item from the receipt below.</p>
            ) : (
              <ul className="divide-y divide-border/60">
                {items.map(item => {
                  const total = (item.price || 0) * (item.qty || 1);

                  if (editingId === item.id) {
                    const onKeys = (e: React.KeyboardEvent) => {
                      if (e.key === 'Enter') { e.preventDefault(); saveEdit(); }
                      if (e.key === 'Escape') setEditingId(null);
                    };
                    return (
                      <li key={item.id} className="px-4 py-2.5 bg-accent/20">
                        <div className="grid grid-cols-[1fr_56px] sm:grid-cols-[1fr_64px_140px_auto] gap-2 items-center">
                          <input
                            autoFocus type="text" value={editDraft.name} placeholder="Item name"
                            onChange={e => setEditDraft(d => ({ ...d, name: e.target.value }))} onKeyDown={onKeys}
                            aria-label="Item name"
                            className="min-w-0 bg-card border border-border rounded-lg px-3 py-1.5 text-sm font-bold outline-none focus:ring-2 ring-primary/20"
                          />
                          <input
                            type="text" inputMode="numeric" value={editDraft.qty || ''} placeholder="1"
                            onChange={e => setEditDraft(d => ({ ...d, qty: digitsOnly(e.target.value) }))} onKeyDown={onKeys}
                            onFocus={e => e.target.select()}
                            aria-label="Item quantity"
                            className="w-full bg-card border border-border rounded-lg py-1.5 text-sm text-center font-bold text-primary outline-none focus:ring-2 ring-primary/20 tabular-nums"
                          />
                          <div className="relative col-span-2 sm:col-span-1">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground pointer-events-none">Rp</span>
                            <input
                              type="text" inputMode="numeric" value={editDraft.price ? editDraft.price.toLocaleString('id-ID') : ''} placeholder="0"
                              onChange={e => setEditDraft(d => ({ ...d, price: digitsOnly(e.target.value) }))} onKeyDown={onKeys}
                              aria-label="Item price per item"
                              className="w-full bg-card border border-border rounded-lg py-1.5 pl-9 pr-3 text-sm text-right font-medium outline-none focus:ring-2 ring-primary/20 tabular-nums"
                            />
                          </div>
                          <div className="col-span-2 sm:col-span-1 flex items-center justify-end gap-1">
                            <button type="button" onClick={saveEdit} aria-label="Save item"
                              className="p-1.5 rounded-lg bg-primary text-primary-foreground"><Check size={16} /></button>
                            <button type="button" onClick={() => setEditingId(null)} aria-label="Cancel editing"
                              className="p-1.5 rounded-lg text-muted-foreground hover:bg-accent"><X size={16} /></button>
                            <button type="button" onClick={() => removeItem(item.id)} aria-label="Delete item"
                              className="p-1.5 rounded-lg text-muted-foreground hover:text-red-500 hover:bg-red-500/10"><Trash2 size={16} /></button>
                          </div>
                        </div>
                      </li>
                    );
                  }

                  const shared = item.assignees.length;
                  const everyone = people.length > 0 && people.every(p => item.assignees.includes(p.id));
                  const expanded = expandedItemId === item.id && people.length > 0;
                  const unassigned = shared === 0 && people.length > 0;
                  return (
                    <li key={item.id} className={`transition-colors ${expanded ? 'bg-primary/5' : unassigned ? 'bg-amber-500/5 border-l-2 border-l-amber-500' : ''}`}>
                    <div className="flex items-center gap-3 px-4 py-2">
                      <button
                        type="button"
                        onClick={() => setExpandedItemId(current => (current === item.id ? null : item.id))}
                        disabled={people.length === 0}
                        aria-expanded={expanded}
                        aria-label={`Choose who had ${item.name || 'this item'}`}
                        className="flex items-center gap-3 flex-1 min-w-0 text-left disabled:cursor-default"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline justify-between gap-2">
                            <span className="text-sm font-bold truncate">{item.name || 'Unnamed item'}</span>
                            <span className="text-sm font-black tabular-nums shrink-0">{formatIDR(total)}</span>
                          </span>
                          <span className="flex items-center gap-1.5 mt-0.5 min-w-0">
                            {item.qty > 1 && (
                              <span className="text-[11px] text-muted-foreground shrink-0">{item.qty} × {formatIDR(item.price)}{people.length > 0 ? ' ·' : ''}</span>
                            )}
                            {people.length === 0 ? null : shared === 0 ? (
                              <span className="text-[11px] font-bold text-amber-600">Not assigned</span>
                            ) : (
                              <>
                                <span className="flex -space-x-1.5 shrink-0">
                                  {item.assignees.slice(0, 5).map(id => (
                                    <span key={id} title={personById.get(id)?.name}
                                      className="size-4 rounded-full ring-2 ring-card text-[7px] font-black text-white flex items-center justify-center"
                                      style={{ backgroundColor: colorOf(id) }}>
                                      {initials(personById.get(id)?.name ?? '')}
                                    </span>
                                  ))}
                                </span>
                                <span className="text-[11px] text-muted-foreground truncate">
                                  {shared === 1 ? personById.get(item.assignees[0])?.name : `shared by ${shared} · ${formatIDR(total / shared)} each`}
                                </span>
                              </>
                            )}
                          </span>
                        </span>
                        {people.length > 0 && (
                          <ChevronDown size={16} className={`text-muted-foreground shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
                        )}
                      </button>
                      {people.length > 0 && (
                        <select
                          value={item.paidBy ?? ''} onChange={e => setPayer(item.id, e.target.value)}
                          aria-label={`Who paid for ${item.name || 'this item'}`} title="Who paid for this item"
                          className={`hidden sm:block max-w-[8rem] truncate text-[10px] font-bold py-1 pl-1.5 pr-1 rounded-lg shrink-0 outline-none focus:ring-2 ring-primary/20 cursor-pointer ${item.paidBy ? 'bg-accent text-foreground' : 'bg-transparent text-muted-foreground hover:bg-accent'}`}
                        >
                          <option value="">Paid by?</option>
                          {people.map(p => <option key={p.id} value={p.id}>Paid by {p.name}</option>)}
                        </select>
                      )}
                      {people.length > 1 && (
                        <button
                          type="button" onClick={() => assignEveryone(item.id)}
                          aria-pressed={everyone} aria-label={`Everyone had ${item.name || 'this item'}`} title="Everyone"
                          className={`hidden sm:flex items-center text-[10px] font-bold px-2 py-1 rounded-lg shrink-0 transition-colors ${everyone ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-accent'}`}
                        >
                          Everyone
                        </button>
                      )}
                      <button
                        type="button" onClick={() => startEdit(item)} aria-label={`Edit ${item.name || 'item'}`} title="Edit item"
                        className="p-1.5 rounded-lg text-muted-foreground hover:text-primary hover:bg-primary/10 shrink-0 transition-colors"
                      >
                        <Pencil size={14} />
                      </button>
                    </div>
                    {expanded && (
                      <div className="px-4 pb-3 -mt-0.5 space-y-2">
                      <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={`Who had ${item.name || 'this item'}`}>
                        {/* On phones the row has no room for Everyone / Paid by, so they live here */}
                        {people.length > 1 && (
                          <button
                            type="button" onClick={() => assignEveryone(item.id)} aria-pressed={everyone}
                            className={`sm:hidden flex items-center gap-1.5 pl-1.5 pr-2.5 py-0.5 rounded-full border text-xs font-bold transition-colors ${everyone ? 'border-transparent bg-primary text-primary-foreground' : 'border-border bg-card text-muted-foreground'}`}
                          >
                            <Users size={14} /> Everyone
                          </button>
                        )}
                        {people.map(p => {
                          const had = item.assignees.includes(p.id);
                          return (
                            <button
                              key={p.id} type="button" onClick={() => toggleAssignee(item.id, p.id)} aria-pressed={had}
                              className={`flex items-center gap-1.5 pl-0.5 pr-2.5 py-0.5 rounded-full border text-xs font-bold transition-colors ${had ? 'border-transparent text-white' : 'border-border bg-card text-muted-foreground hover:bg-accent/50'}`}
                              style={had ? { backgroundColor: colorOf(p.id) } : undefined}
                            >
                              <span
                                className={`size-5 rounded-full text-[9px] font-black flex items-center justify-center text-white ${had ? 'bg-white/25' : ''}`}
                                style={had ? undefined : { backgroundColor: colorOf(p.id) }}
                              >
                                {had ? <Check size={11} strokeWidth={3} /> : initials(p.name)}
                              </span>
                              {p.name}
                            </button>
                          );
                        })}
                      </div>
                      <label className="sm:hidden flex items-center gap-2 text-xs font-bold text-muted-foreground">
                        Paid by
                        <select
                          value={item.paidBy ?? ''} onChange={e => setPayer(item.id, e.target.value)}
                          aria-label={`Who paid for ${item.name || 'this item'}`}
                          className={`flex-1 min-w-0 text-xs font-bold py-1.5 px-2 rounded-lg border border-border outline-none focus:ring-2 ring-primary/20 ${item.paidBy ? 'bg-card text-foreground' : 'bg-card text-muted-foreground'}`}
                        >
                          <option value="">Not set</option>
                          {people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </select>
                      </label>
                      </div>
                    )}
                    </li>
                  );
                })}
              </ul>
            )}

            {/* New item entry */}
            <div className="px-4 py-3 border-t border-dashed border-border bg-accent/10 grid grid-cols-[1fr_56px] sm:grid-cols-[1fr_64px_140px_auto] gap-2 items-center">
              <input
                ref={draftNameRef}
                type="text" value={draft.name} placeholder={items.length === 0 ? 'e.g. Iced Americano' : 'Next item'}
                onChange={e => setDraft(d => ({ ...d, name: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitDraft(); } }}
                aria-label="New item name"
                className="min-w-0 bg-card border border-border rounded-lg px-3 py-1.5 text-sm font-bold outline-none focus:ring-2 ring-primary/20 placeholder:font-medium placeholder:text-muted-foreground/50"
              />
              <input
                type="text" inputMode="numeric" value={draft.qty || ''} placeholder="1"
                onChange={e => setDraft(d => ({ ...d, qty: digitsOnly(e.target.value) }))}
                onFocus={e => e.target.select()}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitDraft(); } }}
                aria-label="New item quantity"
                className="w-full bg-card border border-border rounded-lg py-1.5 text-sm text-center font-bold text-primary outline-none focus:ring-2 ring-primary/20 tabular-nums"
              />
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground pointer-events-none">Rp</span>
                <input
                  type="text" inputMode="numeric" value={draft.price ? draft.price.toLocaleString('id-ID') : ''} placeholder="Price"
                  onChange={e => setDraft(d => ({ ...d, price: digitsOnly(e.target.value) }))}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitDraft(); } }}
                  aria-label="New item price per item"
                  className="w-full bg-card border border-border rounded-lg py-1.5 pl-9 pr-3 text-sm text-right font-medium outline-none focus:ring-2 ring-primary/20 tabular-nums placeholder:text-muted-foreground/50"
                />
              </div>
              <button
                type="button" onClick={commitDraft} disabled={!draftHasContent} aria-label="Add item"
                className="h-full flex items-center justify-center gap-1 px-3 rounded-lg bg-primary text-primary-foreground text-xs font-bold disabled:opacity-40 transition-opacity"
              >
                <PlusCircle size={14} /> <span className="hidden sm:inline">Add</span>
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-border bg-accent/20">
              <span className="text-[11px] text-muted-foreground">Press Enter to add an item · <Pencil size={10} className="inline" /> to change or delete one</span>
              <div className="text-right shrink-0">
                <span className="text-[10px] font-black uppercase tracking-wider text-muted-foreground block">Subtotal</span>
                <span className="font-black text-primary tabular-nums text-lg">{formatIDR(calculations.totalSubtotal)}</span>
              </div>
            </div>
          </div>

        </div>

        {/* RIGHT COLUMN: Results */}
        <div className="xl:col-span-4 flex flex-col gap-6">
          <div className="flex flex-col gap-6">
            {/* Summary Card */}
            <div className="bg-gradient-to-br from-primary to-primary/80 rounded-2xl border border-primary/30 shadow-xl overflow-hidden text-primary-foreground relative">
              <div className="absolute -top-24 -right-24 size-48 bg-white/10 rounded-full blur-2xl pointer-events-none" />
              <div className="absolute -bottom-12 -left-12 size-32 bg-black/20 rounded-full blur-xl pointer-events-none" />
              <div className="p-6 relative z-10 flex flex-col">
                <span className="text-primary-foreground/80 font-bold text-xs uppercase tracking-widest mb-1">Grand Total</span>
                <span className="text-4xl font-black tabular-nums tracking-tighter">{formatIDR(calculations.targetGrandTotal)}</span>
                <div className="h-px w-full bg-white/20 my-6" />
                <div className="flex justify-between items-center mb-3">
                  <span className="text-primary-foreground/80 font-medium text-sm">Subtotal</span>
                  <span className="font-bold tabular-nums">{formatIDR(calculations.totalSubtotal)}</span>
                </div>
                <div className="flex justify-between items-center mb-3">
                  <span className="text-red-200 font-medium text-sm">Tax & Service</span>
                  <span className="font-bold tabular-nums">+ {formatIDR(calculations.taxNominal + calculations.serviceNominal)}</span>
                </div>
                <div className="flex justify-between items-center mb-3">
                  <span className="text-blue-200 font-medium text-sm">Other Fees</span>
                  <span className="font-bold tabular-nums">+ {formatIDR(deliveryFee + adminFee)}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-green-300 font-medium text-sm">Discount</span>
                  <span className="font-bold tabular-nums text-green-300">- {formatIDR(calculations.discountNominal)}</span>
                </div>
              </div>
            </div>

            {/* Tax, Service & Fees: one entry row, applied ones listed below */}
            <div className="bg-card rounded-2xl border border-border shadow-sm p-4">
              <h3 className="font-bold text-sm uppercase tracking-wider text-muted-foreground mb-3 flex items-center gap-2">
                <Calculator size={16} /> Tax, Service & Fees
              </h3>
              <form onSubmit={e => { e.preventDefault(); applyModifier(); }} className="flex flex-col gap-2">
                <div className="flex gap-2">
                  <select
                    value={modKey} onChange={e => pickModifier(e.target.value as ModifierKey)} aria-label="Which charge or discount"
                    className="flex-1 min-w-0 bg-field rounded-lg py-2 px-3 text-sm font-bold outline-none focus:ring-2 ring-primary/20 cursor-pointer"
                  >
                    {MODIFIERS.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
                  </select>
                  {modMeta.percent && (
                    <div className="flex bg-accent/50 p-0.5 rounded-lg border border-border/50 shrink-0">
                      {(['percentage', 'nominal'] as const).map(t => (
                        <button
                          key={t} type="button" onClick={() => setModType(t)} aria-pressed={modType === t}
                          className={`px-3 rounded-md text-xs font-bold transition-colors ${modType === t ? 'bg-background shadow-sm text-foreground border border-border/50' : 'text-muted-foreground'}`}
                        >
                          {t === 'percentage' ? '%' : 'Rp'}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex gap-2">
                  <div className="relative flex-1 min-w-0">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground pointer-events-none">
                      {modMeta.percent && modType === 'percentage' ? '%' : 'Rp'}
                    </span>
                    <input
                      type="text" inputMode="numeric" value={modValue ? modValue.toLocaleString('id-ID') : ''} placeholder="0"
                      onChange={e => setModValue(digitsOnly(e.target.value))} aria-label={`${modMeta.label} amount`}
                      className="w-full bg-field rounded-lg pl-9 pr-3 py-2 text-sm font-bold outline-none focus:ring-2 ring-primary/20 tabular-nums"
                    />
                  </div>
                  <button type="submit" className="px-4 rounded-lg bg-primary text-primary-foreground text-xs font-bold shrink-0">Apply</button>
                </div>
              </form>
              {appliedModifiers.length > 0 && (
                <ul className="mt-3 divide-y divide-border/50 border-t border-border">
                  {appliedModifiers.map(m => (
                    <li key={m.key} className="flex items-center gap-2 py-1.5 text-sm">
                      <button type="button" onClick={() => pickModifier(m.key)} title="Change" className="flex-1 min-w-0 flex justify-between gap-3 text-left hover:text-primary">
                        <span className="font-bold truncate">{m.label}{m.percent && modifierState[m.key].type === 'percentage' ? ` ${modifierState[m.key].value}%` : ''}</span>
                        <span className={`tabular-nums font-bold shrink-0 ${m.key === 'discount' ? 'text-green-600' : ''}`}>
                          {m.key === 'discount' ? '−' : '+'}{formatIDR(modifierNominal[m.key])}
                        </span>
                      </button>
                      <button type="button" onClick={() => modifierState[m.key].setValue(0)} aria-label={`Remove ${m.label}`}
                        className="p-1 rounded-md text-muted-foreground hover:text-red-500 hover:bg-red-500/10 shrink-0">
                        <X size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Owed per person */}
            <div className="bg-card rounded-2xl border border-border shadow-sm flex flex-col">
              <div className="p-4 border-b border-border bg-accent/30 flex justify-between items-center">
                <h3 className="font-bold whitespace-nowrap text-sm uppercase tracking-wider text-muted-foreground">Owed Per Person</h3>
                <Receipt size={16} className="text-muted-foreground" />
              </div>
              <div className="p-2">
                {Object.keys(calculations.subtotalByPerson).length === 0 || calculations.totalSubtotal === 0 ? (
                  <div className="p-6 text-center text-sm font-medium text-muted-foreground/60 italic">
                    Add items and people to see the breakdown.
                  </div>
                ) : (
                  <ul className="divide-y divide-border/50">
                    {Object.entries(calculations.subtotalByPerson).map(([person, data]) => {
                      const isExpanded = expandedPeople.includes(person);
                      const personId = people.find(p => p.name === person)?.id;
                      const lines = calculations.calculatedItems.filter(i => (i.personName.trim() || 'Unassigned') === person);
                      const toggleExpand = () =>
                        setExpandedPeople(isExpanded ? expandedPeople.filter(p => p !== person) : [...expandedPeople, person]);
                      return (
                        <li key={person} className="flex flex-col p-2 transition-colors">
                          <button type="button" onClick={toggleExpand} aria-expanded={isExpanded}
                            className="flex justify-between items-center p-2 hover:bg-accent/40 rounded-xl cursor-pointer group text-left">
                            <div className="flex items-center gap-3 min-w-0">
                              <div className="size-8 rounded-full text-white flex items-center justify-center font-black text-xs uppercase shadow-sm shrink-0"
                                style={{ backgroundColor: personId ? colorOf(personId) : '#94a3b8' }}>
                                {person === 'Unassigned' ? '?' : initials(person)}
                              </div>
                              <span className={`font-bold text-sm tracking-tight truncate ${person === 'Unassigned' ? 'text-muted-foreground italic' : ''}`}>{person}</span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="font-black tabular-nums text-primary">{formatIDR(data.total)}</span>
                              {isExpanded ? <ChevronUp size={16} className="text-muted-foreground" /> : <ChevronDown size={16} className="text-muted-foreground group-hover:text-foreground" />}
                            </div>
                          </button>

                          <AnimatePresence>
                            {isExpanded && (
                              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
                                <div className="bg-accent/20 rounded-xl p-3 mt-1 ml-11 text-xs border border-border/50 space-y-2">
                                  {lines.map(line => (
                                    <div key={line.id} className="flex justify-between gap-3">
                                      <span className="text-muted-foreground font-medium truncate">{line.itemName || 'Item'}</span>
                                      <span className="font-bold tabular-nums shrink-0">{formatIDR(line.price)}</span>
                                    </div>
                                  ))}
                                  <div className="h-px bg-border/60" />
                                  {data.tax > 0 && (
                                    <div className="flex justify-between text-rose-500">
                                      <span className="font-medium">Tax</span><span className="font-bold tabular-nums">+{formatIDR(data.tax)}</span>
                                    </div>
                                  )}
                                  {data.service > 0 && (
                                    <div className="flex justify-between text-orange-500">
                                      <span className="font-medium">Service</span><span className="font-bold tabular-nums">+{formatIDR(data.service)}</span>
                                    </div>
                                  )}
                                  {data.fees > 0 && (
                                    <div className="flex justify-between text-blue-500">
                                      <span className="font-medium">Other Fees</span><span className="font-bold tabular-nums">+{formatIDR(data.fees)}</span>
                                    </div>
                                  )}
                                  {data.discount > 0 && (
                                    <div className="flex justify-between text-green-500">
                                      <span className="font-medium">Discount</span><span className="font-bold tabular-nums">-{formatIDR(data.discount)}</span>
                                    </div>
                                  )}
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>

            {/* My expense: your share of this bill recorded in Activity */}
            {pricedItems.length > 0 && people.length > 0 && (
              <div className="bg-card rounded-2xl border border-border shadow-sm p-4 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-bold text-sm uppercase tracking-wider text-muted-foreground">My Expense</h3>
                  {linkedExpense && <span className="text-[10px] font-bold text-primary bg-primary/10 px-2 py-0.5 rounded-full">Recorded</span>}
                </div>
                <div className="flex items-center gap-2">
                  <label htmlFor="split-me" className="text-xs font-bold text-muted-foreground shrink-0">I am</label>
                  <select
                    id="split-me" value={me} onChange={e => setMe(e.target.value)}
                    className="flex-1 min-w-0 bg-field rounded-lg py-2 px-3 text-sm font-bold outline-none focus:ring-2 ring-primary/20 cursor-pointer"
                  >
                    <option value="">Pick a person…</option>
                    {people.map(p => <option key={p.id} value={p.name}>{p.name}</option>)}
                  </select>
                  {myShare && <span className="font-black tabular-nums text-primary shrink-0">{formatIDR(myShare.amount)}</span>}
                </div>
                {linkedExpense && myShare && linkedExpense.amount !== myShare.amount && (
                  <p className="text-[11px] font-bold text-amber-600">
                    The expense says {formatIDR(linkedExpense.amount)}; your share is now {formatIDR(myShare.amount)}. Update it below.
                  </p>
                )}
                {!expenseOpen ? (
                  <button
                    type="button" onClick={() => setExpenseOpen(true)} disabled={!me}
                    className="w-full py-2 rounded-lg border border-primary/30 text-primary text-sm font-bold hover:bg-primary/5 disabled:opacity-40"
                  >
                    {linkedExpense ? 'Update my expense…' : 'Record my share as expense…'}
                  </button>
                ) : (
                  <div className="flex flex-col gap-3 pt-1">
                    <ChipSelect
                      label="Wallet" value={expWalletId} options={wallets} order={hints.walletOrder} onChange={setExpWalletId}
                      onAdd={async (name) => addWallet({ name, icon: 'Wallet', color: '#10b981', balance: 0 })}
                    />
                    <ChipSelect
                      label="Category" value={expCategoryId} options={categories.filter(c => c.type === 'expense')}
                      order={hints.categoryOrder} allowDeselect onChange={setExpCategoryId}
                      onAdd={async (name) => addCategory({ name, icon: 'Tag', color: '#64748b', type: 'expense' })}
                    />
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="split-exp-date" className="text-xs font-bold text-muted-foreground">Date</label>
                      <input
                        id="split-exp-date" type="date" value={expDate} onChange={e => setExpDate(e.target.value)}
                        className="w-full bg-field rounded-lg py-2 px-3 text-sm font-bold outline-none focus:ring-2 ring-primary/20"
                      />
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Saves the bill, then records &ldquo;{title.trim() || 'Split bill'}&rdquo; as an expense with {me}&apos;s {myShare?.lines.length ?? 0} item{myShare?.lines.length === 1 ? '' : 's'} as its details.
                    </p>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => setExpenseOpen(false)} className="px-4 py-2 rounded-lg text-sm font-bold text-muted-foreground hover:bg-accent">Cancel</button>
                      <button
                        type="button" onClick={recordExpense} disabled={isSaving}
                        className="flex-1 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-bold disabled:opacity-50"
                      >
                        {isSaving ? 'Saving...' : linkedExpense ? 'Save & update expense' : 'Save & record expense'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

          </div>
        </div>
      </div>

      {/* Who pays whom: full width, one table, so all transfers fit one screenshot */}
      {pricedItems.length > 0 && people.length > 0 && (
        <div className="bg-card rounded-2xl border border-border shadow-sm flex flex-col">
          <div className="p-4 border-b border-border bg-accent/30 flex justify-between items-center">
            <h3 className="font-bold whitespace-nowrap text-sm uppercase tracking-wider text-muted-foreground">Who Pays Whom</h3>
            <ArrowRightLeft size={16} className="text-muted-foreground" />
          </div>
          <div className="p-4 flex flex-col gap-4">
            {itemsWithoutPayer.length > 0 && (
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <p className={`text-[11px] flex-1 ${hasPayers ? 'font-bold text-amber-600' : 'text-muted-foreground'}`}>
                  {hasPayers
                    ? `${itemsWithoutPayer.length} item${itemsWithoutPayer.length > 1 ? 's have' : ' has'} no payer yet.`
                    : 'Did someone pay out of their own pocket? Set "Paid by" on each item, or pick one person for everything.'}
                </p>
                <select
                  value="" onChange={e => setPayerForRest(e.target.value)}
                  aria-label={hasPayers ? 'Set the payer of the remaining items' : 'Set the payer of every item'}
                  className="sm:w-64 bg-field rounded-lg py-2 px-3 text-sm font-bold outline-none focus:ring-2 ring-primary/20 cursor-pointer"
                >
                  <option value="">{hasPayers ? 'The rest was paid by…' : 'Everything was paid by…'}</option>
                  {people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
            )}

            {settlement.complete && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
                {/* Transfers: one card per person who pays */}
                <div className="lg:col-span-2 flex flex-col gap-3">
                  {settlement.transfers.length === 0 ? (
                    <p className="text-sm font-bold text-center text-muted-foreground py-2">Everyone is settled. No transfers needed.</p>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-[11px] text-muted-foreground">Everyone pays the person who bought their items.</p>
                        <button
                          type="button" onClick={() => setOpenPayers(allPayersOpen ? [] : transferGroups.map(g => g.from))} aria-pressed={allPayersOpen}
                          className="flex items-center gap-1 text-[11px] font-bold text-primary px-2 py-1 rounded-lg hover:bg-primary/10 shrink-0"
                        >
                          {allPayersOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                          {allPayersOpen ? 'Hide all details' : 'Show all details'}
                        </button>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                        {transferGroups.map(g => {
                          const fromId = people.find(p => p.name === g.from)?.id;
                          const open = openPayers.includes(g.from);
                          return (
                            <div key={g.from} className="rounded-xl border border-border bg-accent/20 p-3">
                              <div className="flex items-center gap-2.5 pb-2 border-b border-border/60">
                                <span className="size-8 rounded-full text-white text-[11px] font-black flex items-center justify-center shrink-0"
                                  style={{ backgroundColor: fromId ? colorOf(fromId) : '#94a3b8' }}>
                                  {initials(g.from)}
                                </span>
                                <span className="font-bold text-sm flex-1 truncate">{g.from}</span>
                                <span className="text-right shrink-0">
                                  <span className="block text-[10px] font-black uppercase tracking-wider text-muted-foreground">Pays</span>
                                  <span className="font-black tabular-nums text-rose-500">{formatIDR(g.total)}</span>
                                </span>
                                <button
                                  type="button" aria-expanded={open}
                                  aria-label={`${open ? 'Hide' : 'Show'} item details for ${g.from}`} title={open ? 'Hide item details' : 'Show item details'}
                                  onClick={() => setOpenPayers(open ? openPayers.filter(n => n !== g.from) : [...openPayers, g.from])}
                                  className="p-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent shrink-0"
                                >
                                  <ChevronDown size={16} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
                                </button>
                              </div>
                              <ul className="divide-y divide-border/40">
                                {g.transfers.map(t => (
                                  <li key={t.to} className="py-2">
                                    <div className="flex items-center gap-2 text-sm">
                                      <ArrowRight size={13} className="text-muted-foreground shrink-0" />
                                      <span className="font-bold flex-1 truncate">{t.to}</span>
                                      <span className="font-black tabular-nums text-primary">{formatIDR(t.amount)}</span>
                                    </div>
                                    {open && (
                                      <div className="mt-1.5 ml-5 text-[11px] space-y-0.5">
                                        {t.owed.map((l, k) => (
                                          <div key={'o' + k} className="flex justify-between gap-3 text-muted-foreground">
                                            <span className="truncate">{l.item}</span>
                                            <span className="tabular-nums shrink-0">{formatIDR(l.amount)}</span>
                                          </div>
                                        ))}
                                        {t.offset.map((l, k) => (
                                          <div key={'x' + k} className="flex justify-between gap-3 text-green-600">
                                            <span className="truncate">− {l.item} <span className="opacity-70">(paid by {g.from})</span></span>
                                            <span className="tabular-nums shrink-0">−{formatIDR(l.amount)}</span>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>

                {/* Balance per person */}
                <div>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-[10px] font-black uppercase tracking-wider text-muted-foreground">
                        <th className="text-left font-black pb-2">Person</th>
                        <th className="text-right font-black pb-2">Paid</th>
                        <th className="text-right font-black pb-2">Share</th>
                        <th className="text-right font-black pb-2">Balance</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50 border-t border-border">
                      {settlement.balances.map(b => (
                        <tr key={b.person}>
                          <td className="py-2 font-bold truncate max-w-[6rem]">{b.person}</td>
                          <td className="py-2 text-right tabular-nums">{formatIDR(b.paid)}</td>
                          <td className="py-2 text-right tabular-nums">{formatIDR(b.share)}</td>
                          <td className={`py-2 text-right tabular-nums font-black ${b.net > 0 ? 'text-green-600' : b.net < 0 ? 'text-rose-500' : 'text-muted-foreground'}`}>
                            {b.net > 0 ? '+' : b.net < 0 ? '−' : ''}{formatIDR(Math.abs(b.net))}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="text-[10px] text-muted-foreground mt-2">Balance = paid − share. Positive gets money back, negative still has to pay.</p>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
