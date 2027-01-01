import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { FeatureGate } from "@/features/core/subscription";

import { OwnerPinModal } from "@/components/security/OwnerPinModal";
import {
  PERMISSION_LABELS,
  POS_PERMISSIONS,
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  usePermission,
  type StaffRole,
} from "@/features/core/staff/permissions";
import { createStaffLocalFirst, deactivateStaffLocalFirst, listStaffSnapshot, updateStaffLocalFirst, type StaffMember } from "@/features/core/staff/local-actions";
import { getStaffLocationAssignments, updateStaffLocationAssignments, type StaffLocationAccessRow } from "@/features/core/staff/api";
import { Edit, MapPin, ShieldAlert, UserPlus, UserRoundX, UsersRound, WifiOff } from "lucide-react";
import { DataTableCard, EmptyState, PageHeader, PageShell, PermissionDenied, SyncBadge } from "@/components/shared";
import { MIN_NEW_PASSWORD_LENGTH, passwordProblem } from "@/features/core/auth/api";
import { useAppLanguage, type TranslationKey } from "@/features/core/settings/i18n";

const STAFF_QUERY_KEY = ["staff-users-local"];
const MANAGEABLE_STAFF_ROLES = ["manager", "cashier", "viewer"] as const satisfies readonly StaffRole[];
const DISPLAYED_STAFF_ROLES: StaffRole[] = ["owner", ...MANAGEABLE_STAFF_ROLES];
const ROLE_HELP_KEYS: Record<typeof MANAGEABLE_STAFF_ROLES[number], TranslationKey> = {
  manager: "staff.roleHelp.manager",
  cashier: "staff.roleHelp.cashier",
  viewer: "staff.roleHelp.viewer",
};

interface StaffFormState {
  id?: string;
  name: string;
  mobile: string;
  email: string;
  password: string;
  role: StaffRole;
}

const emptyForm: StaffFormState = {
  name: "",
  mobile: "",
  email: "",
  password: "",
  role: "cashier",
};

function roleBadgeVariant(role: StaffRole) {
  if (role === "owner") return "default" as const;
  if (role === "manager") return "secondary" as const;
  return "outline" as const;
}

function memberToForm(member: StaffMember): StaffFormState {
  return {
    id: member.id,
    name: member.name,
    mobile: member.mobile ?? "",
    email: member.email ?? "",
    password: "",
    role: member.role,
  };
}

function isActive(member: StaffMember) {
  return member.isActive !== false && !member.deletedAt && !member.deactivatedAt;
}

function permissionSummary(member: StaffMember) {
  if (member.role === "owner") return "Full owner access";
  const visible = member.permissions.slice(0, 4).map((permission) => PERMISSION_LABELS[permission]);
  const remaining = member.permissions.length - visible.length;
  return `${visible.join(", ")}${remaining > 0 ? ` +${remaining} more` : ""}`;
}

export default function StaffPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { toast } = useToast();
  const { t } = useAppLanguage();
  const queryClient = useQueryClient();
  const manageStaff = usePermission("manage_staff");
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<StaffFormState>(emptyForm);
  const [pinOpen, setPinOpen] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<"save" | "deactivate" | "locations" | null>(null);
  const [deactivateTarget, setDeactivateTarget] = useState<StaffMember | null>(null);
  const [saving, setSaving] = useState(false);
  const [locationOpen, setLocationOpen] = useState(false);
  const [locationTarget, setLocationTarget] = useState<StaffMember | null>(null);
  const [locationDraft, setLocationDraft] = useState<StaffLocationAccessRow[]>([]);

  const staffQuery = useQuery({ queryKey: STAFF_QUERY_KEY, queryFn: listStaffSnapshot, staleTime: 2_000 });
  const staff = staffQuery.data?.members ?? [];
  const showingCachedStaff = staffQuery.data?.source === "cache";
  const locationTargetId = locationTarget?.server_id ?? (locationTarget?.sync_status === "synced" ? locationTarget.id : undefined);
  const locationAccess = useQuery({
    queryKey: ["staff-location-access", locationTargetId],
    queryFn: () => getStaffLocationAssignments(locationTargetId!),
    enabled: locationOpen && Boolean(locationTargetId),
  });

  useEffect(() => {
    if (locationAccess.data) setLocationDraft(locationAccess.data.locations);
  }, [locationAccess.data]);

  const activeCount = useMemo(() => staff.filter(isActive).length, [staff]);
  const inactiveCount = useMemo(() => staff.filter((member) => !isActive(member)).length, [staff]);

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: STAFF_QUERY_KEY });
  }

  function openCreate() {
    if (!manageStaff.allowed) {
      toast({ title: "Permission denied", description: manageStaff.reason, variant: "destructive" });
      return;
    }
    if (showingCachedStaff) {
      toast({ title: "Internet required", description: "Reconnect and refresh before creating a login. Offline mode never enables unverified staff access.", variant: "destructive" });
      return;
    }
    setForm(emptyForm);
    setFormOpen(true);
  }

  function openEdit(member: StaffMember) {
    if (!manageStaff.allowed) {
      toast({ title: "Permission denied", description: manageStaff.reason, variant: "destructive" });
      return;
    }
    if (showingCachedStaff) {
      toast({ title: "Internet required", description: "Reconnect and refresh before changing staff access.", variant: "destructive" });
      return;
    }
    setForm(memberToForm(member));
    setFormOpen(true);
  }

  function changeRole(role: StaffRole) {
    setForm((current) => ({ ...current, role }));
  }

  function requestSave() {
    if (!manageStaff.allowed) {
      toast({ title: "Permission denied", description: manageStaff.reason, variant: "destructive" });
      return;
    }
    if (!form.name.trim()) {
      toast({ title: "Name required", variant: "destructive" });
      return;
    }
    if (!form.mobile.trim() && !form.email.trim()) {
      toast({ title: "Mobile or email required", variant: "destructive" });
      return;
    }
    const password = form.password.trim();
    if ((!form.id || password) && password.length < MIN_NEW_PASSWORD_LENGTH) {
      toast({ title: t("auth.passwordMin", { min: MIN_NEW_PASSWORD_LENGTH }), variant: "destructive" });
      return;
    }
    setPendingAction("save");
    setPinError(null);
    setPinOpen(true);
  }

  function requestDeactivate(member: StaffMember) {
    if (!manageStaff.allowed) {
      toast({ title: "Permission denied", description: manageStaff.reason, variant: "destructive" });
      return;
    }
    if (showingCachedStaff) {
      toast({ title: "Internet required", description: "Reconnect and refresh before deactivating a login.", variant: "destructive" });
      return;
    }
    setDeactivateTarget(member);
    setPendingAction("deactivate");
    setPinError(null);
    setPinOpen(true);
  }

  function openLocations(member: StaffMember) {
    if (!manageStaff.allowed) return;
    setLocationTarget(member);
    setLocationDraft([]);
    setLocationOpen(true);
  }

  function changeLocation(locationId: string, patch: Partial<StaffLocationAccessRow>) {
    setLocationDraft((current) => current.map((row) => row.id === locationId ? { ...row, ...patch } : row));
  }

  function requestLocationSave() {
    if (!locationDraft.some((row) => row.assigned)) {
      toast({ title: "Assign at least one location", description: "Deactivate the staff account if it should have no store access.", variant: "destructive" });
      return;
    }
    setPendingAction("locations");
    setPinError(null);
    setPinOpen(true);
  }

  async function confirmWithPin(ownerPin: string, reason: string) {
    setSaving(true);
    setPinError(null);
    try {
      if (pendingAction === "save") {
        if (form.id) {
          await updateStaffLocalFirst({ ...form, id: form.id, ownerPin, ownerPinReason: reason || "Staff permission change" });
          toast({ title: "Staff account updated", description: "Confirmed by the server and saved for offline viewing." });
        } else {
          await createStaffLocalFirst({ ...form, ownerPin, ownerPinReason: reason || "Staff permission change" });
          toast({ title: "Staff member added", description: "The login is active on the server and saved for offline viewing." });
        }
        setFormOpen(false);
      }
      if (pendingAction === "deactivate" && deactivateTarget) {
        await deactivateStaffLocalFirst(deactivateTarget.id, ownerPin, reason || "Deactivated by owner");
        toast({ title: "Staff deactivated", description: "Server sessions were revoked before the local list changed." });
      }
      if (pendingAction === "locations" && locationTargetId) {
        const locations = locationDraft.filter((row) => row.assigned).map((row) => ({
          locationId: row.id,
          canSell: row.canSell,
          canPurchase: row.canPurchase,
          canManageInventory: row.canManageInventory,
          canTransfer: row.canTransfer,
        }));
        await updateStaffLocationAssignments(locationTargetId, locations, ownerPin);
        toast({ title: "Store access updated", description: `${locationTarget?.name ?? "Staff"} can now work only in the selected locations.` });
        setLocationOpen(false);
        void queryClient.invalidateQueries({ queryKey: ["staff-location-access", locationTargetId] });
      }
      setPinOpen(false);
      setPendingAction(null);
      setDeactivateTarget(null);
      refresh();
    } catch (error) {
      const problem = passwordProblem(error, t);
      if (problem) {
        // The PIN was right; the password needs changing, so go back to the form.
        setPinOpen(false);
        toast({ title: problem, variant: "destructive" });
        return;
      }
      setPinError(error instanceof Error ? error.message : "Action failed. Check PIN and try again.");
    } finally {
      setSaving(false);
    }
  }

  const content = (
    <>
        <PageHeader
          title={<span className="flex items-center gap-2"><UsersRound size={24} />Staff & Permissions</span>}
          description="Manage roles and enforce exactly which stores each person can sell, purchase, or adjust stock in."
          actions={(
            <>
              <Badge variant="outline">{activeCount} active</Badge>
              <Badge variant="outline">{inactiveCount} inactive</Badge>
              <Button onClick={openCreate} disabled={showingCachedStaff}><UserPlus size={15} className="mr-1.5" />Add staff</Button>
            </>
          )}
        />

        {!manageStaff.allowed ? <PermissionDenied message={manageStaff.reason} /> : null}

        {showingCachedStaff ? (
          <Alert className="border-amber-200 bg-amber-50 text-amber-950">
            <WifiOff className="h-4 w-4" />
            <AlertTitle>Staff list is read-only offline</AlertTitle>
            <AlertDescription>{staffQuery.data?.warning}</AlertDescription>
          </Alert>
        ) : null}

        <Tabs defaultValue="staff" className="space-y-4">
          <TabsList>
            <TabsTrigger value="staff">Staff</TabsTrigger>
            <TabsTrigger value="matrix">Permission matrix</TabsTrigger>
          </TabsList>

          <TabsContent value="staff" className="space-y-3">
            <DataTableCard
              title="Activated staff"
              tableLabel="Staff accounts"
              className="[&_.data-table-scroll]:overflow-x-hidden"
              loading={staffQuery.isLoading}
              empty={!staffQuery.isLoading && staff.length === 0}
              emptyState={<EmptyState title="No staff added yet" description="Owner account can still use the app." />}
            >
              <div className="min-w-0 space-y-3">
                {staff.map((member) => (
                  <div key={member.id} className="flex min-w-0 flex-col gap-4 rounded-2xl border border-[#e1e8f2] bg-white p-4 shadow-[0_8px_24px_rgba(15,23,42,0.04)] md:flex-row md:items-center md:justify-between">
                    <div className="min-w-0 flex-1 space-y-2.5">
                      <div className="flex min-w-0 items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="break-words font-semibold leading-5 text-foreground">{member.name}</p>
                          <p className="mt-1 break-all text-xs text-muted-foreground">
                            {member.mobile || member.email || "No contact"}
                            {member.lastActiveAt ? ` • Last active ${new Date(member.lastActiveAt).toLocaleString("en-IN")}` : ""}
                          </p>
                        </div>
                        <SyncBadge className="max-w-[9rem] shrink-0" status="synced" label={showingCachedStaff ? "last saved" : "server confirmed"} />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={roleBadgeVariant(member.role)}>{ROLE_LABELS[member.role]}</Badge>
                        <Badge variant={isActive(member) ? "secondary" : "outline"}>{isActive(member) ? "Active" : "Deactivated"}</Badge>
                      </div>
                      <p className="break-words text-xs leading-5 text-muted-foreground">{permissionSummary(member)}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" className="h-11 flex-1 rounded-xl sm:flex-none" variant="outline" onClick={() => openEdit(member)} disabled={!manageStaff.allowed || member.role === "owner" || showingCachedStaff}><Edit size={14} className="mr-1" />Edit</Button>
                      {member.role !== "owner" ? <Button size="sm" className="h-11 flex-1 rounded-xl sm:flex-none" variant="outline" onClick={() => openLocations(member)} disabled={!manageStaff.allowed}><MapPin size={14} className="mr-1" />Stores</Button> : null}
                      {member.role !== "owner" && isActive(member) ? <Button size="sm" className="h-11 flex-1 rounded-xl sm:flex-none" variant="outline" onClick={() => requestDeactivate(member)} disabled={!manageStaff.allowed || showingCachedStaff}><UserRoundX size={14} className="mr-1" />Deactivate</Button> : null}
                    </div>
                  </div>
                ))}
              </div>
            </DataTableCard>
          </TabsContent>

          <TabsContent value="matrix">
            <Card>
              <CardHeader><CardTitle>Role permission matrix</CardTitle></CardHeader>
              <CardContent className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-sm">
                  <thead className="bg-muted/50">
                    <tr><th className="px-3 py-2 text-left">Permission</th>{DISPLAYED_STAFF_ROLES.map((role) => <th key={role} className="px-3 py-2 text-center">{ROLE_LABELS[role]}</th>)}</tr>
                  </thead>
                  <tbody>
                    {POS_PERMISSIONS.map((permission) => (
                      <tr key={permission} className="border-t">
                        <td className="px-3 py-2 font-medium">{PERMISSION_LABELS[permission]}</td>
                        {DISPLAYED_STAFF_ROLES.map((role) => <td key={role} className="px-3 py-2 text-center">{ROLE_PERMISSIONS[role].includes(permission) ? "✅" : "—"}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        <Dialog open={formOpen} onOpenChange={setFormOpen}>
          <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
            <DialogHeader><DialogTitle>{form.id ? "Edit staff permissions" : "Add staff login"}</DialogTitle></DialogHeader>
            <div className="space-y-4">
              <div className="grid md:grid-cols-2 gap-3">
                <Field><Label>Name *</Label><Input className="mt-1" value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} /></Field>
                <Field><Label>Mobile</Label><Input className="mt-1" value={form.mobile} onChange={(event) => setForm((current) => ({ ...current, mobile: event.target.value }))} /></Field>
                <Field><Label>Email</Label><Input className="mt-1" value={form.email} onChange={(event) => setForm((current) => ({ ...current, email: event.target.value }))} /></Field>
                <Field><Label>{form.id ? "New password optional" : "Password *"}</Label><Input type="password" autoComplete="new-password" className="mt-1" placeholder={t("auth.passwordMin", { min: MIN_NEW_PASSWORD_LENGTH })} value={form.password} onChange={(event) => setForm((current) => ({ ...current, password: event.target.value }))} /></Field>
              </div>
              <Field><Label>Role</Label><Select value={form.role} onValueChange={(value) => changeRole(value as StaffRole)}><SelectTrigger className="mt-1"><SelectValue /></SelectTrigger><SelectContent>{MANAGEABLE_STAFF_ROLES.map((role) => <SelectItem key={role} value={role}>{ROLE_LABELS[role]}</SelectItem>)}</SelectContent></Select></Field>
              {form.role !== "owner" ? <p className="text-sm leading-5 text-muted-foreground" data-testid="staff-role-help">{t(ROLE_HELP_KEYS[form.role])}</p> : null}
              <div className="rounded-xl border p-3">
                <div className="mb-2 flex items-center gap-2 font-medium"><ShieldAlert size={16} />Role access enforced by the server</div>
                <p className="text-sm text-muted-foreground">
                  {ROLE_PERMISSIONS[form.role].map((permission) => PERMISSION_LABELS[permission]).join(", ")}
                </p>
              </div>
              <div className="rounded-lg border border-orange-200 bg-orange-50 p-3 text-sm text-orange-900">Staff changes require internet and Owner PIN. The server writes the audit record before this device shows the change.</div>
              <DialogFooter><Button variant="outline" onClick={() => setFormOpen(false)}>Cancel</Button><Button onClick={requestSave}>Continue with PIN</Button></DialogFooter>
            </div>
          </DialogContent>
        </Dialog>

        <Dialog open={locationOpen} onOpenChange={setLocationOpen}>
          <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
            <DialogHeader><DialogTitle>Store access · {locationTarget?.name}</DialogTitle></DialogHeader>
            {!locationTargetId ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
                This staff account is still waiting for cloud sync. Sync it first, then store-level restrictions can be enforced on every device.
              </div>
            ) : locationAccess.isLoading ? (
              <div className="py-8 text-center text-sm text-muted-foreground">Loading store permissions…</div>
            ) : locationAccess.isError ? (
              <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">Could not load store access. Check the connection and try again.</div>
            ) : (
              <div className="space-y-3">
                {!locationAccess.data?.explicitScope ? <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 text-sm text-blue-950">This user currently has legacy all-store access. Saving below switches them to deny-by-default access outside selected stores.</div> : null}
                {locationDraft.map((location) => (
                  <div key={location.id} className="rounded-xl border p-4">
                    <label className="flex items-start gap-3">
                      <Checkbox checked={location.assigned} onCheckedChange={(checked) => changeLocation(location.id, { assigned: checked === true })} />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2 font-semibold">{location.name}{location.isPrimary ? <Badge variant="secondary">Primary</Badge> : null}</span>
                        <span className="text-xs text-muted-foreground">{location.code}{location.city ? ` · ${location.city}` : ""}</span>
                      </span>
                    </label>
                    <div className="mt-3 grid gap-2 pl-7 sm:grid-cols-2 lg:grid-cols-4">
                      {([
                        ["canSell", "Sell & return"],
                        ["canPurchase", "Purchase & receive"],
                        ["canManageInventory", "Adjust inventory"],
                        ["canTransfer", "Transfer stock"],
                      ] as const).map(([field, label]) => (
                        <label key={field} className="flex items-center gap-2 rounded-lg bg-muted/40 p-2 text-xs">
                          <Checkbox disabled={!location.assigned} checked={location.assigned && location[field]} onCheckedChange={(checked) => changeLocation(location.id, { [field]: checked === true })} />
                          <span>{label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
                <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => setLocationOpen(false)}>Cancel</Button><Button onClick={requestLocationSave}>Save with owner PIN</Button></div>
              </div>
            )}
          </DialogContent>
        </Dialog>

        <OwnerPinModal
          open={pinOpen}
          onCancel={() => setPinOpen(false)}
          title={pendingAction === "deactivate" ? "Deactivate staff" : pendingAction === "locations" ? "Approve store access" : "Approve staff permission change"}
          description={pendingAction === "locations" ? "This immediately changes which store data and actions this user can access." : "Owner PIN is required for staff create, edit, or deactivation."}
          confirmLabel={pendingAction === "deactivate" ? "Deactivate" : pendingAction === "locations" ? "Save access" : "Save staff"}
          reasonRequired
          loading={saving}
          error={pinError}
          onConfirm={({ ownerPin, reason }) => confirmWithPin(ownerPin, reason)}
        />
    </>
  );

  if (embedded) return <div className="space-y-4">{content}</div>;

  return (
    <FeatureGate featureName="staff_login">
      <PageShell className="space-y-5">{content}</PageShell>
    </FeatureGate>
  );
}
