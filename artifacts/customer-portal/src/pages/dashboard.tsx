import { useEffect } from "react";
import { Link } from "wouter";
import { Layout } from "@/components/layout";
import { StatusBadge } from "@/components/status-badge";
import { useGetCustomerDashboard } from "@/hooks/use-customer";
import { Folder, Clock, CheckCircle, ArrowRight, ArrowLeft, Loader2, Calendar, FileText, AlertCircle, Shirt, ExternalLink } from "lucide-react";
import { format } from "date-fns";
import { useTranslation } from "@/lib/i18n";

type ServiceRequestItem = {
  requestId: string;
  serviceName: string;
  currency: string;
  total: string;
  status: string;
  statusLabel: string;
  portalPath: string;
  createdAt: string;
  updatedAt: string;
};

type FashionOrderItem = {
  id: number;
  orderName: string;
  serviceType: string;
  status: string;
  statusLabel: string;
  outputs?: Record<string, unknown> | null;
  colorways: string[];
  portalPath: string;
  createdAt: string;
  updatedAt: string;
};

function fashionOutputImageUrl(outputs: Record<string, unknown> | null | undefined): string | null {
  if (!outputs) return null;
  const read = (value: unknown): string | null => {
    if (typeof value === "string" && /^https?:\/\//i.test(value)) return value;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const candidate = record["imageUrl"] ?? record["image_url"] ?? record["url"];
    return typeof candidate === "string" && /^https?:\/\//i.test(candidate) ? candidate : null;
  };
  return read(outputs["front-back-preview"]) ?? read(outputs["flat-design"]);
}

function fashionStatusColor(status: string) {
  if (["review", "revision_requested", "revision_in_progress"].includes(status))
    return "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300";
  if (["approved", "delivered"].includes(status))
    return "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300";
  if (["trademark_flagged", "cancelled"].includes(status))
    return "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300";
  if (["blueprint_ready", "generating"].includes(status))
    return "bg-sky-100 text-sky-800 dark:bg-sky-900/30 dark:text-sky-300";
  return "bg-muted text-muted-foreground";
}

function fmtMoney(amount: string | number, currency = "IDR") {
  const n = typeof amount === "string" ? parseFloat(amount) : amount;
  if (isNaN(n)) return "—";
  if (currency === "IDR") return `Rp${Math.round(n).toLocaleString("id-ID")}`;
  return `${currency} ${n.toLocaleString()}`;
}

function serviceRequestStatusColor(status: string) {
  if (["waiting_customer_approval", "quotation_ready"].includes(status))
    return "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300";
  if (["approved", "completed", "converted_to_project"].includes(status))
    return "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300";
  if (["cancelled", "revision_requested"].includes(status))
    return "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300";
  if (["in_progress", "orchestrating", "waiting_review", "ready_to_build", "waiting_commercial_gate"].includes(status))
    return "bg-sky-100 text-sky-800 dark:bg-sky-900/30 dark:text-sky-300";
  return "bg-muted text-muted-foreground";
}

export default function DashboardPage({ params }: { params: { dashboardToken: string } }) {
  const { t } = useTranslation();
  const { data, isLoading, error } = useGetCustomerDashboard(params.dashboardToken);
  const search = new URLSearchParams(window.location.search);
  const focusRequest = search.get("focusRequest") ?? "";
  const quotationToken = search.get("quotationToken") ?? "";
  const focusedQuotationHref =
    focusRequest && quotationToken
      ? `/request-service/${focusRequest}/quotation?token=${encodeURIComponent(quotationToken)}&fromDashboard=1`
      : "";

  useEffect(() => {
    if (!isLoading && focusRequest) {
      document
        .getElementById(`service-request-${focusRequest}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [focusRequest, isLoading]);

  if (isLoading) {
    return (
      <Layout>
        <div className="flex-1 flex items-center justify-center">
          <div className="flex flex-col items-center gap-4 text-muted-foreground">
            <Loader2 className="w-8 h-8 animate-spin text-primary" />
            <p>{t('dashboard.loading')}</p>
          </div>
        </div>
      </Layout>
    );
  }

  if (error || !data) {
    return (
      <Layout>
        <div className="flex-1 flex items-center justify-center p-4">
          <div className="max-w-md text-center">
            <h2 className="text-2xl font-serif mb-4">{t('dashboard.notFound')}</h2>
            <p className="text-muted-foreground mb-8">{t('dashboard.notFoundDesc')}</p>
            <Link href="/access" className="inline-flex px-6 py-3 bg-foreground text-background rounded-full font-medium">
              {t('dashboard.requestNewLink')}
            </Link>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="container mx-auto px-4 md:px-8 py-12 max-w-6xl">
        <div className="mb-6">
          <Link href="/access" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors group">
            <ArrowLeft className="w-4 h-4 transition-transform group-hover:-translate-x-0.5" />
            Kembali
          </Link>
        </div>
        <div className="mb-12 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl md:text-4xl font-serif font-medium mb-2">
              {t('dashboard.welcome', { name: data.clientName })}
            </h1>
            <p className="text-muted-foreground text-lg">{t('dashboard.subtitle')}</p>
          </div>
          <Link
            href={`/workspace/${params.dashboardToken}`}
            className="inline-flex items-center gap-2 text-sm font-medium bg-foreground text-background px-5 py-2.5 rounded-full hover:bg-foreground/90 transition-colors shrink-0"
          >
            {t('dashboard.openWorkspace')} <ArrowRight className="w-4 h-4" />
          </Link>
        </div>

        {focusedQuotationHref && (
          <div className="mb-8 rounded-2xl border border-amber-300/60 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
              <div>
                <p className="font-semibold text-foreground">Penawaran Anda sudah siap</p>
                <p className="text-sm text-muted-foreground">
                  Anda sudah masuk ke dashboard. Buka penawaran untuk meninjau dan menyetujui harga.
                </p>
              </div>
            </div>
            <Link
              href={focusedQuotationHref}
              className="inline-flex items-center justify-center gap-2 rounded-full bg-primary text-primary-foreground px-5 py-2.5 text-sm font-medium hover:bg-primary/90 transition-colors shrink-0"
            >
              Lihat Penawaran <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 mb-12">
          <div className="bg-card border border-card-border rounded-2xl p-6 shadow-sm flex items-center gap-4">
            <div className="w-12 h-12 bg-primary/10 text-primary rounded-full flex items-center justify-center">
              <Folder className="w-6 h-6" />
            </div>
            <div>
              <p className="text-sm font-medium text-muted-foreground">{t('dashboard.totalProjects')}</p>
              <p className="text-2xl font-serif font-semibold">{data.totalProjects}</p>
            </div>
          </div>

          <div className="bg-card border border-card-border rounded-2xl p-6 shadow-sm flex items-center gap-4">
            <div className="w-12 h-12 bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400 rounded-full flex items-center justify-center">
              <Clock className="w-6 h-6" />
            </div>
            <div>
              <p className="text-sm font-medium text-muted-foreground">{t('dashboard.actionRequired')}</p>
              <p className="text-2xl font-serif font-semibold">{data.pendingReview}</p>
            </div>
          </div>

          <div className="bg-card border border-card-border rounded-2xl p-6 shadow-sm flex items-center gap-4">
            <div className="w-12 h-12 bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 rounded-full flex items-center justify-center">
              <CheckCircle className="w-6 h-6" />
            </div>
            <div>
              <p className="text-sm font-medium text-muted-foreground">{t('dashboard.approved')}</p>
              <p className="text-2xl font-serif font-semibold">{data.approved}</p>
            </div>
          </div>
        </div>

        {/* ── Service Requests ── */}
        {(data as { serviceRequests?: ServiceRequestItem[] }).serviceRequests &&
          (data as { serviceRequests?: ServiceRequestItem[] }).serviceRequests!.length > 0 && (
          <div className="mb-10">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-2xl font-serif font-medium">{t('dashboard.serviceOrders')}</h2>
              <Link href="/services" className="text-sm font-medium text-primary hover:underline">
                {t('dashboard.orderService')}
              </Link>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {(data as { serviceRequests?: ServiceRequestItem[] }).serviceRequests!.map((sr) => {
                const needsAction = ["waiting_customer_approval", "quotation_ready"].includes(sr.status);
                const isFocusedQuotation =
                  sr.requestId === focusRequest && Boolean(quotationToken);
                const href = isFocusedQuotation ? focusedQuotationHref : sr.portalPath;
                return (
                  <Link
                    key={sr.requestId}
                    href={href}
                    className="group block"
                  >
                    <div
                      id={`service-request-${sr.requestId}`}
                      className={`bg-card border rounded-2xl p-6 shadow-sm transition-all h-full flex flex-col group-hover:shadow-md group-hover:border-primary/30 ${
                        isFocusedQuotation
                          ? "border-amber-400 ring-2 ring-amber-300/30"
                          : "border-card-border"
                      }`}
                    >
                      <div className="flex justify-between items-start mb-4 gap-4">
                        <div>
                          <h3 className="text-lg font-serif font-medium line-clamp-1">{sr.serviceName}</h3>
                          <p className="text-xs text-muted-foreground font-mono mt-0.5">{sr.requestId.slice(0, 8)}</p>
                        </div>
                        <span className={`shrink-0 text-xs font-medium px-2.5 py-1 rounded-full ${serviceRequestStatusColor(sr.status)}`}>
                          {sr.statusLabel}
                        </span>
                      </div>

                      {needsAction && (
                        <div className="flex items-center gap-2 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg px-3 py-2 mb-4 text-xs text-amber-800 dark:text-amber-300">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>{t('dashboard.actionNeeded')}</span>
                        </div>
                      )}

                      <div className="flex items-center justify-between mt-auto pt-4 border-t border-border/50">
                        <div className="flex items-center gap-4 text-xs text-muted-foreground">
                          <span className="flex items-center gap-1">
                            <Calendar className="w-3.5 h-3.5" />
                            {format(new Date(sr.updatedAt), 'MMM d, yyyy')}
                          </span>
                          <span className="font-semibold text-foreground">{fmtMoney(sr.total, sr.currency)}</span>
                        </div>
                        <div className="text-primary flex items-center gap-1 text-sm font-medium group-hover:translate-x-1 transition-transform">
                          {isFocusedQuotation ? "Lihat Penawaran" : t('dashboard.view')} <ArrowRight className="w-4 h-4" />
                        </div>
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {/* ── Fashion Design Orders ── */}
        {data.fashionOrders && data.fashionOrders.length > 0 && (
          <div className="mb-10">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-2xl font-serif font-medium flex items-center gap-2">
                <Shirt className="w-5 h-5" /> Fashion Design
              </h2>
              <Link href="/fashion-design" className="text-sm font-medium text-primary hover:underline">
                Buka Fashion Design
              </Link>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {data.fashionOrders.map((order: FashionOrderItem) => {
                const previewUrl = fashionOutputImageUrl(order.outputs);
                const needsAction = ["review", "revision_requested", "revision_in_progress"].includes(order.status);
                return (
                  <div
                    key={order.id}
                    className="bg-card border border-card-border rounded-2xl shadow-sm overflow-hidden flex flex-col"
                  >
                    {previewUrl ? (
                      <a href={previewUrl} target="_blank" rel="noopener noreferrer" className="block group">
                        <img
                          src={previewUrl}
                          alt={order.orderName}
                          loading="lazy"
                          className="w-full aspect-[4/3] object-cover bg-white"
                        />
                      </a>
                    ) : (
                      <div className="aspect-[4/3] bg-muted/30 flex items-center justify-center">
                        <Shirt className="w-12 h-12 text-muted-foreground/40" />
                      </div>
                    )}
                    <div className="p-5 flex flex-col gap-3 flex-1">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <h3 className="text-lg font-serif font-medium">{order.orderName}</h3>
                          <p className="text-xs text-muted-foreground">
                            Order #{order.id} · {order.serviceType}
                          </p>
                        </div>
                        <span className={`shrink-0 text-xs font-medium px-2.5 py-1 rounded-full ${fashionStatusColor(order.status)}`}>
                          {order.statusLabel}
                        </span>
                      </div>

                      {needsAction && (
                        <div className="flex items-center gap-2 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>Hasil desain memerlukan perhatian Anda.</span>
                        </div>
                      )}

                      <div className="flex items-center justify-between mt-auto pt-3 border-t border-border/50">
                        <span className="text-xs text-muted-foreground flex items-center gap-1">
                          <Calendar className="w-3.5 h-3.5" />
                          {format(new Date(order.updatedAt), "MMM d, yyyy")}
                        </span>
                        <div className="flex items-center gap-3">
                          {previewUrl && (
                            <a
                              href={previewUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-xs text-primary hover:underline inline-flex items-center gap-1"
                            >
                              Lihat Hasil <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                          <Link
                            href={order.portalPath}
                            className="text-xs font-medium text-primary hover:underline inline-flex items-center gap-1"
                          >
                            Detail <ArrowRight className="w-3.5 h-3.5" />
                          </Link>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ── Creative Projects ── */}
        <div>
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-2xl font-serif font-medium">{t('dashboard.projects')}</h2>
          </div>

          {data.projects.length === 0 &&
          !(data as { serviceRequests?: ServiceRequestItem[] }).serviceRequests?.length &&
          !data.fashionOrders?.length ? (
            <div className="bg-card border border-card-border rounded-2xl p-12 text-center">
              <Folder className="w-12 h-12 mx-auto text-muted-foreground/50 mb-4" />
              <h3 className="text-xl font-medium mb-2">{t('dashboard.noProjects')}</h3>
              <p className="text-muted-foreground mb-6">
                {t('dashboard.noProjectsDesc')}
              </p>
            </div>
          ) : data.projects.length === 0 ? null : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {data.projects.map((project) => {
                const hasReviewLink = !!project.reviewToken;
                const cardContent = (
                  <div className={`bg-card border border-card-border rounded-2xl p-6 shadow-sm transition-all h-full flex flex-col ${hasReviewLink ? 'group-hover:shadow-md group-hover:border-primary/30' : 'opacity-80'}`}>
                    <div className="flex justify-between items-start mb-4 gap-4">
                      <div>
                        <h3 className="text-lg font-serif font-medium line-clamp-1">{project.brandName}</h3>
                        <p className="text-sm text-muted-foreground">{project.productOrService}</p>
                      </div>
                      <div className="flex flex-col items-end gap-2 shrink-0">
                        <StatusBadge status={project.status} type="project" />
                        <StatusBadge status={project.reviewStatus} type="review" />
                      </div>
                    </div>

                    <p className="text-sm text-foreground/80 line-clamp-2 mb-6 flex-1">{project.goal}</p>

                    {project.quotationStatus && (
                      <div className={`flex items-center justify-between mb-4 px-3 py-2 rounded-lg text-xs ${
                        project.quotationStatus === 'sent'
                          ? 'bg-primary/10 text-primary'
                          : project.quotationStatus === 'approved'
                          ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300'
                          : 'bg-muted text-muted-foreground'
                      }`}>
                        <span className="flex items-center gap-1.5 font-medium">
                          <FileText className="w-3.5 h-3.5" />
                          {project.quotationStatus === 'sent'
                            ? t('dashboard.quotationWaiting')
                            : project.quotationStatus === 'approved'
                            ? t('dashboard.quotationApproved')
                            : project.quotationStatus === 'rejected'
                            ? t('dashboard.quotationDeclined')
                            : t('dashboard.quotationExpired')}
                        </span>
                        {typeof project.quotationTotal === 'number' && (
                          <span className="font-semibold">{project.quotationCurrency} {project.quotationTotal.toLocaleString()}</span>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between mt-auto pt-4 border-t border-border/50">
                      <div className="flex items-center gap-4 text-xs text-muted-foreground">
                        <span className="flex items-center gap-1">
                          <Calendar className="w-3.5 h-3.5" />
                          {format(new Date(project.updatedAt), 'MMM d, yyyy')}
                        </span>
                        {project.assetCount > 0 && (
                          <span className="flex items-center gap-1">
                            <Folder className="w-3.5 h-3.5" />
                            {t('dashboard.assetCount', { count: project.assetCount })}
                          </span>
                        )}
                      </div>
                      {hasReviewLink ? (
                        <div className="text-primary flex items-center gap-1 text-sm font-medium group-hover:translate-x-1 transition-transform">
                          {t('dashboard.view')} <ArrowRight className="w-4 h-4" />
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground italic">{t('dashboard.useSavedLink')}</span>
                      )}
                    </div>
                  </div>
                );

                const linkHref = project.quotationStatus === 'sent'
                  ? `/quotation/${project.reviewToken}`
                  : `/review/${project.reviewToken}`;

                return hasReviewLink ? (
                  <Link key={project.projectId} href={linkHref} className="group block">
                    {cardContent}
                  </Link>
                ) : (
                  <div key={project.projectId} className="block cursor-default"
                    title={t('dashboard.useSavedLink')}>
                    {cardContent}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Layout>
  );
}
