import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { restaurantWebsiteUrl } from "@/features/core/customer-order/restaurant-website";
import { useAppLanguage, type TranslationKey } from "@/features/core/settings/i18n";
import {
  ChefHat, Clock, ExternalLink, Flame, Loader2, Palette, Search, Settings2, Sparkles, Trash2, Utensils,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, useMoneyDraft, useQuantityDraft } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { PageHeader } from "@/components/shared/PageHeader";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { CHIP_TONES } from "@/lib/chip-tones";
import { useAuth } from "@/features/core/auth/useAuth";
import { useSettingsPrefs } from "@/features/core/settings/use-settings-prefs";
import type { FoodType, MenuAddonGroup, MenuBoard, MenuDish } from "@/types/api";
import { getMenuBoard, listAddonGroups, saveComboComponents, saveDishAddonGroups, saveDishVariations, updateDishMenu, type ComboComponentInput, type DishVariationInput } from "../service/restaurant-api";
import { halfAndFullPortions } from "../service/portions";
import { AddonManagerDialog } from "./components/AddonManagerDialog";
import {
  BLANK_BRAND, guestCancellationWindow, guestOrdersEnabled, MENU_THEME_OPTIONS, readMenuBrand, readRestaurantSettings,
  themeOption, toStoredBrand, type MenuBrand,
} from "../service/menu-branding";

/**
 * The menu card, from the kitchen's side.
 *
 * A dish is an ordinary product and keeps its price, tax and stock on the
 * Products screen — this page owns only what a menu adds and a shelf has no
 * word for: which course it belongs to, whether it is veg, how hot, how long
 * the kitchen needs, and whether it can be served tonight.
 *
 * That last one is the reason this screen exists as something separate from
 * Products. "We've run out of fish tonight" happens at 8pm, in a hurry, and it
 * is not the same statement as "we don't sell fish" — one is an apology and the
 * other is a delisting. A catalogue with a single Active switch forces a cook to
 * say the wrong one, and a dish delisted at 8pm is a dish nobody remembers to
 * bring back on Tuesday.
 */

// The label is a key, not a word: this array is module scope and has no
// dictionary to read. Whoever renders a mark resolves it.
const FOOD_TYPES: Array<{ key: FoodType; labelKey: TranslationKey; ring: string }> = [
  { key: "veg", labelKey: "restaurant.menu.markVeg", ring: "#15803d" },
  { key: "nonveg", labelKey: "restaurant.menu.markNonVeg", ring: "#b91c1c" },
  { key: "egg", labelKey: "restaurant.menu.markEgg", ring: "#d97706" },
  { key: "vegan", labelKey: "restaurant.menu.markVegan", ring: "#15803d" },
  { key: "jain", labelKey: "restaurant.menu.markJain", ring: "#15803d" },
];

const SUGGESTED_TAGS = ["bestseller", "chef-special", "new", "must-try"];

const rupees = (n: number) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export default function MenuPage() {
  const { toast } = useToast();
  const { t } = useAppLanguage();
  const { shop } = useAuth();
  const [, navigate] = useLocation();
  const { prefs, patch, hydrated } = useSettingsPrefs();

  const [board, setBoard] = useState<MenuBoard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<MenuDish | null>(null);
  const [brandOpen, setBrandOpen] = useState(false);
  const [addonsOpen, setAddonsOpen] = useState(false);
  const [addonGroups, setAddonGroups] = useState<MenuAddonGroup[]>([]);

  const refresh = useCallback(async () => {
    try {
      const [nextBoard, nextAddonGroups] = await Promise.all([getMenuBoard(), listAddonGroups()]);
      setBoard(nextBoard);
      setAddonGroups(nextAddonGroups);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("restaurant.menu.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const courses = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!board) return [];
    return board.courses
      .map((section) => ({
        course: section.course,
        dishes: needle
          ? section.dishes.filter((dish) => dish.name.toLowerCase().includes(needle))
          : section.dishes,
      }))
      .filter((section) => section.dishes.length > 0);
  }, [board, search]);

  /** Every dish on the board, for building a combo out of the menu that exists. */
  const allDishes = useMemo(
    () => board?.courses.flatMap((section) => section.dishes) ?? [],
    [board],
  );

  const stats = useMemo(() => {
    const all = board?.courses.flatMap((section) => section.dishes) ?? [];
    return {
      total: all.length,
      offTonight: all.filter((dish) => !dish.menuAvailable).length,
      uncategorised: all.filter((dish) => !dish.menuCourse).length,
      withRecipes: all.filter((dish) => dish.hasRecipe).length,
    };
  }, [board]);

  /**
   * Optimistic, because 86ing a dish happens with a guest already waiting and a
   * switch that takes a round trip to move is a switch a cook taps twice. The
   * board is refetched on failure so the screen can never keep a change the
   * server refused.
   */
  async function saveDish(dish: MenuDish, patchBody: Parameters<typeof updateDishMenu>[1]) {
    setBoard((current) => current && {
      ...current,
      courses: current.courses.map((section) => ({
        ...section,
        dishes: section.dishes.map((row) => (row.id === dish.id ? { ...row, ...patchBody } as MenuDish : row)),
      })),
    });
    try {
      await updateDishMenu(dish.id, patchBody);
      // A course change moves the dish between sections, which only a refetch
      // can regroup correctly.
      if ("menuCourse" in patchBody) await refresh();
    } catch (err) {
      await refresh();
      toast({
        title: t("restaurant.menu.saveFailed"),
        description: err instanceof Error ? err.message : t("restaurant.menu.putBack"),
        variant: "destructive",
      });
    }
  }

  /**
   * Not optimistic, unlike the 86 switch above.
   *
   * A price is worth a round trip: the server is what rejects a duplicate portion
   * name or an unpriced row, and a cart that opened on a portion the server never
   * accepted would charge from a menu only this screen believes in.
   */
  async function savePortions(dish: MenuDish, rows: DishVariationInput[]) {
    const before = dish.variations ?? [];
    const unchanged = before.length === 0 && rows.length === 0;
    if (unchanged) return;
    try {
      await saveDishVariations(dish.id, rows);
      await refresh();
    } catch (err) {
      await refresh();
      toast({
        title: t("restaurant.menu.savePortionsFailed"),
        description: err instanceof Error ? err.message : t("restaurant.menu.putBack"),
        variant: "destructive",
      });
    }
  }

  /**
   * Also a round trip, and for a sharper reason than portions.
   *
   * The server is what refuses a combo that contains itself or another combo —
   * the rule that makes expansion terminate. A screen that accepted one
   * optimistically would show a thali it can never sell.
   */
  async function saveCombo(dish: MenuDish, rows: ComboComponentInput[]) {
    const before = dish.comboComponents ?? [];
    if (before.length === 0 && rows.length === 0) return;
    try {
      await saveComboComponents(dish.id, rows);
      await refresh();
    } catch (err) {
      await refresh();
      toast({
        title: t("restaurant.menu.saveComboFailed"),
        description: err instanceof Error ? err.message : t("restaurant.menu.putBack"),
        variant: "destructive",
      });
    }
  }

  async function saveDishAddons(dish: MenuDish, groupIds: string[]) {
    await saveDishAddonGroups(dish.id, groupIds);
    await refresh();
  }

  const brand = readMenuBrand(prefs);
  const guestOrders = guestOrdersEnabled(prefs);
  const cancellationMinutes = guestCancellationWindow(prefs);
  const menuUrl = restaurantWebsiteUrl(brand.websiteUrl) ?? (shop?.id ? `/t/${shop.id}` : "");

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center text-ink-muted">
        <Loader2 className="mr-2 animate-spin" size={18} /> {t("restaurant.menu.loading")}
      </div>
    );
  }

  return (
    <div className="space-y-5 p-4 lg:p-6" data-testid="menu-page">
      <PageHeader
        title={t("restaurant.menu.title")}
        description={t("restaurant.menu.description")}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="h-11 lg:mouse:h-10 gap-2 rounded-[10px] font-bold" onClick={() => setBrandOpen(true)}>
              <Palette size={15} /> {t("restaurant.menu.look")}
            </Button>
            <Button variant="outline" className="h-11 lg:mouse:h-10 gap-2 rounded-[10px] font-bold" onClick={() => setAddonsOpen(true)}>
              <Settings2 size={15} /> {t("restaurant.menu.addons")}
            </Button>
            <Button variant="outline" className="h-11 lg:mouse:h-10 gap-2 rounded-[10px] font-bold" onClick={() => navigate("/kitchen-stock")}>
              <ChefHat size={15} /> {t("restaurant.menu.kitchenStock")}
            </Button>
            {menuUrl ? (
              <Button asChild className="h-11 lg:mouse:h-10 gap-2 rounded-[10px] font-black">
                <a href={menuUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={15} /> {t("restaurant.menu.previewGuest")}
                </a>
              </Button>
            ) : null}
          </div>
        }
      />

      {error ? (
        <div className="rounded-xl border border-[#fecaca] bg-[#fef2f2] p-3 text-[13px] text-[#b91c1c]">{error}</div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat icon={<Utensils size={15} />} label={t("restaurant.menu.statDishes")} value={String(stats.total)} />
        <Stat icon={<Flame size={15} />} label={t("restaurant.menu.statOffTonight")} value={String(stats.offTonight)} tone={stats.offTonight > 0 ? "orange" : undefined} />
        <Stat icon={<Sparkles size={15} />} label={t("restaurant.menu.statNoCourse")} value={String(stats.uncategorised)} tone={stats.uncategorised > 0 ? "amber" : undefined} />
        <Stat icon={<ChefHat size={15} />} label={t("restaurant.menu.statWithRecipes")} value={String(stats.withRecipes)} />
      </div>

      {/* The bare input was 20px tall — the border box around it is what looked
          tappable, so the field itself carries the height rather than the wrapper. */}
      <div className="flex items-center gap-2 rounded-xl border bg-white px-3">
        <Search size={15} className="shrink-0 text-ink-icon" />
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t("restaurant.menu.findDish")}
          aria-label={t("restaurant.menu.findDish")}
          className="h-11 w-full bg-transparent text-[13px] outline-none lg:mouse:h-10"
          data-testid="menu-search"
        />
      </div>

      {courses.length === 0 ? (
        <div className="rounded-2xl border border-dashed p-10 text-center text-[13px] text-ink-muted">
          {board?.dishCount === 0
            ? "No dishes yet. Add them on the Products screen — then set the course and veg mark here."
            : "Nothing matches that search."}
        </div>
      ) : null}

      {courses.map((section) => (
        <section key={section.course} className="space-y-2">
          <h2 className="text-[12px] font-black uppercase tracking-wider text-ink-muted">
            {section.course} <span className="text-ink-muted">· {section.dishes.length}</span>
          </h2>
          <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {section.dishes.map((dish) => (
              <DishCard
                key={dish.id}
                dish={dish}
                onEdit={() => setEditing(dish)}
                onToggleAvailable={(next) => void saveDish(dish, { menuAvailable: next })}
              />
            ))}
          </div>
        </section>
      ))}

      {editing ? (
        <DishEditor
          dish={editing}
          courses={board?.suggestedCourses ?? []}
          usedCourses={board?.courses.map((section) => section.course) ?? []}
          onClose={() => setEditing(null)}
          onSave={async (patchBody) => {
            await saveDish(editing, patchBody);
            setEditing(null);
          }}
          onSavePortions={(rows) => savePortions(editing, rows)}
          allDishes={allDishes}
          onSaveCombo={(rows) => saveCombo(editing, rows)}
          addonGroups={addonGroups}
          onSaveAddons={(groupIds) => saveDishAddons(editing, groupIds)}
        />
      ) : null}

      <AddonManagerDialog open={addonsOpen} groups={addonGroups} onClose={() => setAddonsOpen(false)} onChanged={refresh} />

      <BrandEditor
        open={brandOpen}
        brand={brand}
        guestOrders={guestOrders}
        cancellationMinutes={cancellationMinutes}
        disabled={!hydrated}
        shopName={shop?.name ?? ""}
        onClose={() => setBrandOpen(false)}
        onSave={async (next, nextGuestOrders, nextCancellationMinutes) => {
          const existing = readRestaurantSettings(prefs);
          const saved = await patch({
            restaurant: {
              ...existing,
              brand: toStoredBrand(next),
              dineIn: { ...(existing.dineIn ?? {}), guestOrders: nextGuestOrders, cancellationWindowMinutes: nextCancellationMinutes },
            },
          }, { immediate: true });
          if (!saved) {
            toast({ title: t("restaurant.website.saveFailedTitle"), description: t("restaurant.website.saveFailedDescription"), variant: "destructive" });
            return;
          }
          setBrandOpen(false);
          toast({ title: t("restaurant.website.savedTitle"), description: t("restaurant.website.savedDescription") });
        }}
      />
    </div>
  );
}

function Stat({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: string; tone?: keyof typeof CHIP_TONES }) {
  return (
    <div className="rounded-2xl border bg-white p-3.5">
      <div className="flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider text-ink-muted">
        {icon} {label}
      </div>
      <div className={cn("mt-1 font-display text-[20px] font-black", tone ? "text-[#b45309]" : "text-[var(--brand-ink)]")}>{value}</div>
    </div>
  );
}

function FoodMark({ foodType }: { foodType: FoodType | null }) {
  const { t } = useAppLanguage();
  const mark = FOOD_TYPES.find((row) => row.key === foodType);
  if (!mark) return null;
  return (
    <span
      title={t(mark.labelKey)}
      aria-label={t(mark.labelKey)}
      className="grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[3px] border-[1.5px]"
      style={{ borderColor: mark.ring }}
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: mark.ring }} />
    </span>
  );
}

function DishCard({
  dish, onEdit, onToggleAvailable,
}: {
  dish: MenuDish;
  onEdit: () => void;
  onToggleAvailable: (next: boolean) => void;
}) {
  const { t } = useAppLanguage();
  // A dish with a recipe that cannot be made is a different fact from one the
  // cook switched off, and the card says which — otherwise the only way to find
  // out is to turn the switch back on and watch it do nothing.
  const shortOfIngredients = dish.hasRecipe && dish.portionsLeft !== null && dish.portionsLeft <= 0;
  return (
    <div
      data-testid={`menu-dish-${dish.id}`}
      className={cn("flex flex-col gap-2 rounded-2xl border bg-white p-3.5", !dish.menuAvailable && "bg-[#fafafa]")}
    >
      <div className="flex items-start justify-between gap-2">
        <button type="button" onClick={onEdit} aria-label={`Edit ${dish.name}`} className="min-h-11 min-w-0 flex-1 text-left">
          <div className="flex items-center gap-1.5">
            <FoodMark foodType={dish.foodType} />
            <span className={cn("truncate font-display text-[15px] font-black text-[var(--brand-ink)]", !dish.menuAvailable && "text-ink-muted line-through")}>
              {dish.name}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
            <span className="font-black text-[var(--brand-ink)]">{rupees(dish.price)}</span>
            {dish.prepMinutes ? <span className="flex items-center gap-0.5"><Clock size={10} /> {dish.prepMinutes}m</span> : null}
            {dish.spiceLevel ? (
              <span className="flex items-center">
                {Array.from({ length: dish.spiceLevel }).map((_, index) => <Flame key={index} size={10} className="text-[#dc2626]" />)}
              </span>
            ) : null}
            {dish.kitchenIngredient ? (
              <span className="rounded-full bg-[#f1f5f9] px-1.5 py-0.5 text-[9.5px] font-black uppercase text-[#475569]" title={t("restaurant.menu.kitchenOnlyHelp")}>
                {t("restaurant.menu.kitchenOnly")}
              </span>
            ) : null}
            {dish.hasRecipe && dish.portionsLeft !== null ? (
              <span className={cn("rounded-full px-1.5 py-0.5 text-[9.5px] font-black uppercase",
                CHIP_TONES[dish.portionsLeft <= 0 ? "red" : dish.portionsLeft <= 5 ? "amber" : "green"])}>
                {t("restaurant.menu.portionsLeft", { count: dish.portionsLeft })}
              </span>
            ) : null}
          </div>
          {dish.tags.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {dish.tags.map((tag) => (
                <span key={tag} className="rounded-full bg-[#eef2ff] px-1.5 py-0.5 text-[9.5px] font-black uppercase tracking-wide text-[#4338ca]">
                  {tag.replace(/-/g, " ")}
                </span>
              ))}
            </div>
          ) : null}
        </button>

        <div className="flex flex-col items-end gap-1">
          <Switch
            checked={dish.menuAvailable}
            onCheckedChange={onToggleAvailable}
            aria-label={`${dish.name} available tonight`}
            data-testid={`menu-available-${dish.id}`}
          />
          <span className="text-[9.5px] font-black uppercase tracking-wide text-ink-muted">
            {dish.menuAvailable ? "On" : "86'd"}
          </span>
        </div>
      </div>

      {shortOfIngredients ? (
        <p className="rounded-lg bg-[#fff7ed] px-2 py-1.5 text-[11px] font-semibold text-[#9a3412]">
          {t("restaurant.menu.ingredientsOut")}
        </p>
      ) : null}
    </div>
  );
}

function DishEditor({
  dish, courses, usedCourses, onClose, onSave, onSavePortions, allDishes, onSaveCombo, addonGroups, onSaveAddons,
}: {
  dish: MenuDish;
  courses: string[];
  usedCourses: string[];
  onClose: () => void;
  onSave: (patch: Parameters<typeof updateDishMenu>[1]) => Promise<void>;
  onSavePortions: (rows: DishVariationInput[]) => Promise<void>;
  /** Every dish, so a combo can be built out of the menu that already exists. */
  allDishes: MenuDish[];
  onSaveCombo: (rows: ComboComponentInput[]) => Promise<void>;
  addonGroups: MenuAddonGroup[];
  onSaveAddons: (groupIds: string[]) => Promise<void>;
}) {
  const { t } = useAppLanguage();
  const [course, setCourse] = useState(dish.menuCourse ?? "");
  const [foodType, setFoodType] = useState<FoodType | null>(dish.foodType);
  const [spice, setSpice] = useState(dish.spiceLevel ?? 0);
  const [prep, setPrep] = useState(dish.prepMinutes ? String(dish.prepMinutes) : "");
  const [tags, setTags] = useState<string[]>(dish.tags);
  const [comboRows, setComboRows] = useState<ComboComponentInput[]>(
    () => (dish.comboComponents ?? []).map((row) => ({
      componentProductId: row.componentProductId,
      quantity: row.quantity,
    })),
  );
  const [portions, setPortions] = useState<DishVariationInput[]>(
    () => (dish.variations ?? []).map((row) => ({
      unitCode: row.unitCode,
      name: row.name,
      price: row.price,
      portionFactor: row.portionFactor,
      isDefault: row.isDefault,
    })),
  );
  const [saving, setSaving] = useState(false);
  const [selectedAddonGroupIds, setSelectedAddonGroupIds] = useState<string[]>(
    () => (dish.addonGroups ?? []).map((group) => group.id),
  );

  const options = useMemo(
    () => [...new Set([...usedCourses.filter((row) => row !== "Other"), ...courses])],
    [usedCourses, courses],
  );

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader><DialogTitle>{dish.name}</DialogTitle></DialogHeader>

        <div className="space-y-3.5 py-1">
          <Field className="space-y-1.5">
            <Label>{t("restaurant.menu.course")}</Label>
            <Input
              value={course}
              list="menu-course-options"
              placeholder={t("restaurant.menu.coursePlaceholder")}
              onChange={(event) => setCourse(event.target.value)}
            />
            {/* A datalist rather than a select: "Dim sum", "Thali" and "Tandoor"
                are courses too, and a fixed list quietly tells every restaurant
                that is not North Indian that this was not built for them. */}
            <datalist id="menu-course-options">
              {options.map((option) => <option key={option} value={option} />)}
            </datalist>
          </Field>

          <div className="space-y-1.5">
            <span className="text-sm font-medium leading-none">{t("restaurant.menu.foodType")}</span>
            <div className="flex flex-wrap gap-1.5">
              {FOOD_TYPES.map((row) => (
                <button
                  key={row.key}
                  type="button"
                  onClick={() => setFoodType(foodType === row.key ? null : row.key)}
                  className={cn(
                    "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-bold",
                    foodType === row.key ? "border-[var(--brand)] bg-[#eff6ff] text-[var(--brand)]" : "text-ink-muted",
                  )}
                >
                  <span className="grid h-3 w-3 place-items-center rounded-[2px] border-[1.5px]" style={{ borderColor: row.ring }}>
                    <span className="h-1 w-1 rounded-full" style={{ background: row.ring }} />
                  </span>
                  {t(row.labelKey)}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <span className="text-sm font-medium leading-none">{t("restaurant.menu.spice")}</span>
              <div className="flex gap-1">
                {[0, 1, 2, 3].map((level) => (
                  <button
                    key={level}
                    type="button"
                    aria-label={`${t("restaurant.menu.spice")} ${level}`}
                    aria-pressed={spice === level}
                    onClick={() => setSpice(level)}
                    className={cn("flex h-9 flex-1 items-center justify-center rounded-[8px] border text-[12px] font-black",
                      spice === level ? "border-[#dc2626] bg-[#fef2f2] text-danger-ink" : "text-ink-muted")}
                  >
                    {level === 0 ? "—" : Array.from({ length: level }).map((_, index) => <Flame key={index} size={11} />)}
                  </button>
                ))}
              </div>
            </div>
            <Field className="space-y-1.5">
              <Label>{t("restaurant.menu.kitchenTime")}</Label>
              <Input value={prep} inputMode="numeric" placeholder="15" onChange={(event) => setPrep(event.target.value)} />
            </Field>
          </div>

          <PortionEditor rows={portions} hasRecipe={dish.hasRecipe} dishPrice={dish.price} onChange={setPortions} />

          <ComboEditor
            rows={comboRows}
            dish={dish}
            allDishes={allDishes}
            onChange={setComboRows}
          />

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3"><span className="text-sm font-medium leading-none">{t("restaurant.menu.addonGroups")}</span><span className="text-[10.5px] text-ink-muted">{t("restaurant.menu.addonsManagedFrom")}</span></div>
            {addonGroups.length === 0 ? (
              <p className="rounded-xl border border-dashed p-3 text-[11px] text-ink-muted">{t("restaurant.menu.noAddonGroups")}</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {addonGroups.map((group) => {
                  const selected = selectedAddonGroupIds.includes(group.id);
                  return (
                    <button
                      key={group.id}
                      type="button"
                      onClick={() => setSelectedAddonGroupIds((current) => selected ? current.filter((id) => id !== group.id) : [...current, group.id])}
                      className={cn("rounded-xl border p-3 text-left transition-colors", selected ? "border-[var(--brand)] bg-[var(--brand-soft)]" : "bg-white hover:bg-[#f8fafc]")}
                    >
                      <span className="block text-[12px] font-black text-[var(--brand-ink)]">{group.name}</span>
                      <span className="mt-0.5 block text-[10.5px] text-ink-muted">{group.options.length} choices · {group.minSelect > 0 ? `at least ${group.minSelect}` : "optional"}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <span className="text-sm font-medium leading-none">{t("restaurant.menu.tags")}</span>
            <div className="flex flex-wrap gap-1.5">
              {[...new Set([...SUGGESTED_TAGS, ...tags])].map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setTags((current) => current.includes(tag) ? current.filter((row) => row !== tag) : [...current, tag])}
                  className={cn("rounded-full border px-3 py-1.5 text-[11px] font-black uppercase tracking-wide",
                    tags.includes(tag) ? "border-[#4338ca] bg-[#eef2ff] text-[#4338ca]" : "text-ink-muted")}
                >
                  {tag.replace(/-/g, " ")}
                </button>
              ))}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("restaurant.menu.cancel")}</Button>
          <Button
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                // Price-bearing configuration first. If a portion or group is
                // rejected, the descriptive menu fields have not half-saved.
                const named = portions
                  .map((row) => ({ ...row, name: row.name.trim() }))
                  .filter((row) => row.name !== "");
                await onSavePortions(named);
              await onSaveCombo(comboRows.filter((row) => row.componentProductId && row.quantity > 0));
                await onSaveAddons(selectedAddonGroupIds);
                await onSave({
                  menuCourse: course.trim() || null,
                  foodType,
                  spiceLevel: spice > 0 ? spice : null,
                  prepMinutes: prep.trim() ? Math.max(0, Number(prep) || 0) : null,
                  tags,
                });
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Half and Full, Small and Large.
 *
 * A portion is priced on its own, so this is where a dish stops being one price.
 * Billing needs nothing new to charge for it — a portion is stored as the
 * product's selling unit, and the cart already offers those in a priced dropdown.
 */
function PortionEditor({
  rows, hasRecipe, dishPrice, onChange,
}: {
  rows: DishVariationInput[];
  hasRecipe: boolean;
  dishPrice: number;
  onChange: (next: DishVariationInput[]) => void;
}) {
  const { t } = useAppLanguage();
  function update(index: number, patch: Partial<DishVariationInput>) {
    onChange(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  }

  function setDefault(index: number) {
    // Exactly one, because billing opens the cart on exactly one.
    onChange(rows.map((row, position) => ({ ...row, isDefault: position === index })));
  }

  function add(name: string, factor: number, price: number) {
    onChange([...rows, { name, price, portionFactor: factor, isDefault: rows.length === 0 }]);
  }

  function remove(index: number) {
    const next = rows.filter((_, position) => position !== index);
    // Removing the default would leave the dish with none, so the first row takes it.
    if (next.length > 0 && !next.some((row) => row.isDefault)) next[0] = { ...next[0], isDefault: true };
    onChange(next);
  }

  return (
    <div className="space-y-1.5">
      <span className="text-sm font-medium leading-none">{t("restaurant.menu.portions")}</span>
      {rows.length === 0 ? (
        <div className="rounded-[10px] border border-dashed border-[#dbe4f0] p-3">
          <p className="text-[12px] text-ink-muted">
            {t("restaurant.menu.soldOneWay", { price: `₹${dishPrice.toLocaleString("en-IN")}` })}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <button
              type="button"
              className="rounded-full border border-[#dbe4f0] px-3 py-1.5 text-[11px] font-bold text-[#31527e]"
              // One change carrying both rows. Two calls to add() each started from
              // the same empty list, so the second replaced the first.
              onClick={() => onChange(halfAndFullPortions(dishPrice))}
            >
              {t("restaurant.menu.addHalfFull")}
            </button>
            <button
              type="button"
              className="rounded-full border border-[#dbe4f0] px-3 py-1.5 text-[11px] font-bold text-[#31527e]"
              onClick={() => add("Regular", 1, dishPrice)}
            >
              {t("restaurant.menu.addPortion")}
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          {rows.map((row, index) => (
            <PortionRow
              key={row.unitCode ?? `new-${index}`}
              row={row}
              showFactor={hasRecipe}
              onChange={(patch) => update(index, patch)}
              onMakeDefault={() => setDefault(index)}
              onRemove={() => remove(index)}
            />
          ))}
          <button
            type="button"
            className="rounded-full border border-[#dbe4f0] px-3 py-1.5 text-[11px] font-bold text-[#31527e]"
            onClick={() => add("", 1, dishPrice)}
          >
            {t("restaurant.menu.addPortion")}
          </button>
          {hasRecipe ? (
            <p className="text-[11px] leading-4 text-ink-muted">
              {t("restaurant.menu.usesHelp")}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * Build a thali or meal deal out of dishes already on the menu.
 *
 * There is no price field here on purpose: a combo IS a product and is sold at
 * its own price, set on the Products screen like every other dish. What this
 * edits is only the list of what the guest receives — and what it shows back is
 * the number that decides whether the combo is worth offering: the parts' total
 * against the combo's price.
 */
function ComboEditor({
  rows, dish, allDishes, onChange,
}: {
  rows: ComboComponentInput[];
  dish: MenuDish;
  allDishes: MenuDish[];
  onChange: (next: ComboComponentInput[]) => void;
}) {
  const { t } = useAppLanguage();
  const [picking, setPicking] = useState("");

  const priceById = useMemo(
    () => new Map(allDishes.map((row) => [row.id, row.price])),
    [allDishes],
  );
  const nameById = useMemo(
    () => new Map(allDishes.map((row) => [row.id, row.name])),
    [allDishes],
  );

  /**
   * A combo may not contain itself, and may not contain another combo — that is
   * what makes the expansion terminate, and the server refuses both. Leaving them
   * out of the picker means the shopkeeper never gets the refusal at all.
   */
  const choosable = useMemo(
    () => allDishes.filter((row) => (
      row.id !== dish.id
      && !row.isCombo
      && !rows.some((chosen) => chosen.componentProductId === row.id)
    )),
    [allDishes, dish.id, rows],
  );

  const separately = rows.reduce(
    (sum, row) => sum + (priceById.get(row.componentProductId) ?? 0) * row.quantity,
    0,
  );
  const saving = separately - dish.price;

  function add(componentProductId: string) {
    if (!componentProductId) return;
    onChange([...rows, { componentProductId, quantity: 1 }]);
    setPicking("");
  }

  return (
    <div className="space-y-1.5">
      <span className="text-sm font-medium leading-none">{t("restaurant.menu.comboDishes")}</span>
      {rows.length === 0 ? (
        <p className="text-[12px] text-ink-muted">
          {t("restaurant.menu.comboHelp", { price: rupees(dish.price) })}
        </p>
      ) : (
        <div className="space-y-1.5">
          {rows.map((row, index) => (
            <div key={row.componentProductId} className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--brand-ink)]">
                {nameById.get(row.componentProductId) ?? "Dish"}
              </span>
              <ComboQuantity
                quantity={row.quantity}
                onChange={(next) => onChange(rows.map((entry, position) => (
                  position === index ? { ...entry, quantity: next } : entry
                )))}
              />
              <button
                type="button"
                aria-label={`Remove ${nameById.get(row.componentProductId) ?? "this dish"} from the combo`}
                onClick={() => onChange(rows.filter((_, position) => position !== index))}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-[#f1d4d8] text-[#b4404f]"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          <div className="flex items-baseline justify-between rounded-[8px] bg-[#f4f9ff] px-2.5 py-2">
            <span className="text-[11px] text-ink-muted">{t("restaurant.menu.separately", { amount: rupees(separately) })}</span>
            {/* A combo dearer than its parts is a pricing mistake, and saying so is
                more use to an owner than showing a negative "saving". */}
            <span className={cn("text-[11px] font-bold", saving > 0 ? "text-[#15803d]" : "text-[#b4404f]")}>
              {saving > 0 ? `Guest saves ${rupees(saving)}` : saving === 0 ? "Same as buying separately" : `Dearer by ${rupees(-saving)}`}
            </span>
          </div>
        </div>
      )}

      {choosable.length > 0 ? (
        <select
          value={picking}
          aria-label={t("restaurant.menu.addDishToCombo")}
          onChange={(event) => add(event.target.value)}
          className="h-11 lg:mouse:h-9 w-full rounded-[8px] border border-[#dbe4f0] bg-white px-2 text-[12px] font-semibold text-[#31527e]"
        >
          <option value="">{t("restaurant.menu.addDishOption")}</option>
          {choosable.map((row) => (
            <option key={row.id} value={row.id}>{row.name} · {rupees(row.price)}</option>
          ))}
        </select>
      ) : null}
    </div>
  );
}

function ComboQuantity({ quantity, onChange }: { quantity: number; onChange: (next: number) => void }) {
  const { t } = useAppLanguage();
  // A draft, not raw onChange: committing Number("") as 0 on the keystroke that
  // clears the box would drop the dish out of the combo as the shopkeeper typed.
  const props = useQuantityDraft(quantity, onChange);
  return <Input {...props} inputMode="decimal" className="h-11 lg:mouse:h-8 w-16" aria-label={t("restaurant.menu.howMany")} />;
}

function PortionRow({
  row, showFactor, onChange, onMakeDefault, onRemove,
}: {
  row: DishVariationInput;
  showFactor: boolean;
  onChange: (patch: Partial<DishVariationInput>) => void;
  onMakeDefault: () => void;
  onRemove: () => void;
}) {
  const { t } = useAppLanguage();
  // Drafts, not raw onChange: committing Number("") as 0 on the keystroke that
  // clears the box is what once wrote ₹0 across a shop's catalogue.
  const priceProps = useMoneyDraft(row.price, (next) => onChange({ price: next }));
  const factorProps = useQuantityDraft(row.portionFactor ?? 1, (next) => onChange({ portionFactor: next }));

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={onMakeDefault}
        aria-label={`Open the cart on ${row.name || "this portion"}`}
        aria-pressed={row.isDefault === true}
        className={cn(
          "grid h-8 w-8 shrink-0 place-items-center rounded-full border text-[10px] font-black",
          row.isDefault ? "border-[var(--brand)] bg-[#eff6ff] text-[var(--brand)]" : "border-[#dbe4f0] text-ink-muted",
        )}
      >
        {row.isDefault ? "✓" : ""}
      </button>
      <Input
        value={row.name}
        placeholder={t("restaurant.menu.halfPlaceholder")}
        className="h-11 lg:mouse:h-9 flex-1"
aria-label={t("restaurant.menu.portionName")}
        onChange={(event) => onChange({ name: event.target.value })}
      />
      <Input {...priceProps} inputMode="decimal" className="h-11 lg:mouse:h-9 w-20" aria-label={t("restaurant.menu.portionPrice")} />
      {showFactor ? (
        <Input {...factorProps} inputMode="decimal" className="h-11 lg:mouse:h-9 w-16" aria-label={t("restaurant.menu.portionFactor")} />
      ) : null}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${row.name || "this portion"}`}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-[#f1d4d8] text-[#b4404f]"
      >
        <Trash2 size={13} />
      </button>
    </div>
  );
}

/**
 * What makes one restaurant's guest page look like that restaurant's.
 *
 * The preview is a real render of the theme rather than a swatch, because the
 * question an owner is actually asking is "does my menu look right", and a row
 * of coloured circles cannot answer it.
 */
function BrandEditor({
  open, brand, guestOrders, cancellationMinutes, disabled, shopName, onClose, onSave,
}: {
  open: boolean;
  brand: MenuBrand;
  guestOrders: boolean;
  cancellationMinutes: number;
  disabled: boolean;
  shopName: string;
  onClose: () => void;
  onSave: (brand: MenuBrand, guestOrders: boolean, cancellationMinutes: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState<MenuBrand>(brand);
  const [orders, setOrders] = useState(guestOrders);
  const { t } = useAppLanguage();
  const [cancelMinutes, setCancelMinutes] = useState(cancellationMinutes);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) { setDraft(brand ?? BLANK_BRAND); setOrders(guestOrders); setCancelMinutes(cancellationMinutes); }
  }, [open, brand, guestOrders, cancellationMinutes]);

  const preview = themeOption(draft.theme);
  const invalidWebsite = Boolean(draft.websiteUrl?.trim() && !restaurantWebsiteUrl(draft.websiteUrl));
  const invalidHero = Boolean(draft.heroImageUrl?.trim() && !/^https:\/\//i.test(draft.heroImageUrl.trim()));
  const [saveError, setSaveError] = useState("");

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader><DialogTitle>{t("restaurant.website.editorTitle")}</DialogTitle></DialogHeader>

        <div className="space-y-3.5 py-1">
          <div className="rounded-2xl p-4 text-center" style={{ background: preview.surface, color: preview.ink }}>
            <div className="mx-auto mb-2 grid h-10 w-10 place-items-center rounded-xl"
              style={{ background: `${preview.accent}1f`, color: preview.accent }}>
              <ChefHat size={20} />
            </div>
            <div className="font-display text-[17px] font-black">{draft.displayName.trim() || shopName || t("restaurant.website.restaurantFallback")}</div>
            {draft.tagline.trim() ? <div className="mt-0.5 text-[11px]">{draft.tagline}</div> : null}
            <div className="mx-auto mt-2 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-black"
              style={{ background: `${preview.accent}1f`, color: preview.accent }}>
              <Utensils size={11} /> {t("restaurant.website.previewTable")}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="website-style">{t("restaurant.website.designLabel")}</Label>
            <select id="website-style" value={draft.websiteStyle ?? "managed"} onChange={(event) => setDraft({ ...draft, websiteStyle: event.target.value as MenuBrand["websiteStyle"] })} className="min-h-11 w-full rounded-lg border bg-white px-3 text-sm">
              <option value="managed">{t("restaurant.website.styleManaged")}</option>
              <option value="classic">{t("restaurant.website.styleClassic")}</option>
              <option value="cafe">{t("restaurant.website.styleCafe")}</option>
            </select>
            <p className="text-xs text-ink-muted">{t("restaurant.website.styleHelp")}</p>
          </div>
          <div className="flex flex-wrap gap-1.5" aria-label={t("restaurant.website.paletteLabel")}>
            {MENU_THEME_OPTIONS.map((option) => (
              <button
                key={option.key}
                type="button"
                onClick={() => setDraft((current) => ({ ...current, theme: option.key }))}
                className={cn("flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-bold",
                  draft.theme === option.key ? "border-[var(--brand)] text-[var(--brand)]" : "text-ink-muted")}
              >
                <span className="h-3 w-3 rounded-full" style={{ background: option.accent }} />
                {option.label}
              </button>
            ))}
          </div>

          {draft.websiteStyle !== "managed" && draft.websiteStyle && <div className="space-y-3 rounded-xl border p-3">
            <Field><Label>{t("restaurant.website.heroHeadingLabel")}</Label><Input maxLength={100} value={draft.heroHeading ?? ""} placeholder={t("restaurant.website.heroHeadingPlaceholder")} onChange={(event) => setDraft({ ...draft, heroHeading: event.target.value })} /></Field>
            <Field><Label>{t("restaurant.website.heroDescriptionLabel")}</Label><Input maxLength={240} value={draft.heroDescription ?? ""} onChange={(event) => setDraft({ ...draft, heroDescription: event.target.value })} /></Field>
            <Field><Label>{t("restaurant.website.heroPhotoLabel")}</Label><Input maxLength={500} value={draft.heroImageUrl ?? ""} placeholder="https://your-image-host/restaurant.jpg" aria-invalid={invalidHero} onChange={(event) => setDraft({ ...draft, heroImageUrl: event.target.value })} /><p className="mt-1 text-xs text-ink-muted">{t("restaurant.website.heroPhotoHelp")}</p>{invalidHero && <p role="alert" className="text-xs text-red-700">{t("restaurant.website.heroPhotoInvalid")}</p>}</Field>
          </div>}
          <Field className="space-y-1.5">
            <Label>{t("restaurant.website.urlLabel")}</Label>
            <Input value={draft.websiteUrl ?? ""} placeholder="https://dinein-production.up.railway.app/r/my-restaurant" onChange={event => setDraft({ ...draft, websiteUrl: event.target.value })} aria-invalid={invalidWebsite} />
            <p className="text-xs text-ink-muted">{t("restaurant.website.urlHelp")}</p>
            {invalidWebsite && <p role="alert" className="text-xs text-red-700">{t("restaurant.website.urlInvalid")}</p>}
            {restaurantWebsiteUrl(draft.websiteUrl) && <a className="text-sm underline" href={restaurantWebsiteUrl(draft.websiteUrl)!} target="_blank" rel="noreferrer">{t("restaurant.website.viewPublished")}</a>}
          </Field>
          <Field className="space-y-1.5">
            <Label>{t("restaurant.website.nameLabel")}</Label>
            <Input
              value={draft.displayName}
              placeholder={shopName || t("restaurant.website.namePlaceholder")}
              onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
            />
          </Field>
          <Field className="space-y-1.5">
            <Label>{t("restaurant.website.taglineLabel")}</Label>
            <Input
              value={draft.tagline}
              placeholder={t("restaurant.website.taglinePlaceholder")}
              onChange={(event) => setDraft({ ...draft, tagline: event.target.value })}
            />
          </Field>
          <Field className="space-y-1.5">
            <Label>{t("restaurant.website.logoLabel")} <span className="font-normal text-ink-muted">{t("restaurant.website.optional")}</span></Label>
            <Input
              value={draft.logoUrl}
              placeholder="https://…"
              onChange={(event) => setDraft({ ...draft, logoUrl: event.target.value })}
            />
          </Field>
          <Field className="space-y-1.5">
            <Label>{t("restaurant.website.footerLabel")}</Label>
            <Input
              value={draft.footerNote}
              placeholder={t("restaurant.website.footerPlaceholder")}
              onChange={(event) => setDraft({ ...draft, footerNote: event.target.value })}
            />
          </Field>

          <label className="flex items-start gap-3 rounded-xl border p-3">
            <Switch checked={orders} onCheckedChange={setOrders} aria-label={t("restaurant.website.guestOrdersAria")} />
            <span className="text-[12px] leading-relaxed text-[#52627e]">
              <span className="block font-black text-[var(--brand-ink)]">{t("restaurant.website.guestOrdersTitle")}</span>
              {t("restaurant.website.guestOrdersHelp")}
            </span>
          </label>

          <div className="space-y-1.5">
            <Label htmlFor="guest-cancel-window">{t("restaurant.guest.cancelWindow")}</Label>
            <select
              id="guest-cancel-window"
              value={cancelMinutes}
              onChange={(event) => setCancelMinutes(Number(event.target.value))}
              disabled={!orders}
              className="h-11 w-full rounded-[8px] border bg-white px-3 text-[13px]"
            >
              <option value={0}>{t("restaurant.guest.cancelDisabled")}</option>
              {[2, 5, 10, 15, 30].map((count) => <option key={count} value={count}>{t("restaurant.guest.minutes", { count })}</option>)}
            </select>
            <p className="text-[11px] text-ink-muted">{t("restaurant.guest.cancelHelp")}</p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("restaurant.website.cancel")}</Button>
          <Button
            disabled={disabled || saving || invalidWebsite || invalidHero}
            onClick={async () => { setSaving(true); setSaveError(""); try { await onSave(draft, orders, cancelMinutes); } catch (error) { setSaveError(error instanceof Error ? error.message : t("restaurant.website.saveError")); } finally { setSaving(false); } }}
          >
            {saving ? t("restaurant.website.saving") : t("restaurant.website.save")}
          </Button>
        </DialogFooter>
        {saveError && <p role="alert" className="text-sm text-red-700">{saveError}</p>}
      </DialogContent>
    </Dialog>
  );
}
