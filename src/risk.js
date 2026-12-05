// ammolite/src/risk.js — batasan risiko + pelacakan modal paper.
// max_open_positions = 3 adalah ASUMSI (wallet hanya terlihat punya 3 posisi
// terbuka di akhir window) — bukan observasi. Kalibrasi sebelum live.
export class RiskManager {
  constructor(cfg, { startingCapitalSol = null } = {}) {
    this.cfg = cfg;
    this.maxOpen = cfg.risk.max_open_positions;
    this.capitalSol = startingCapitalSol ?? cfg.risk.paper_capital_sol;
    this.startCapitalSol = this.capitalSol;
    this.openCount = 0;
    this.openCapitalSol = 0; // total SOL yang sedang terikat di posisi terbuka
    this.tradesToday = 0;
    this.pnlTodaySol = 0;
    this.dayKey = RiskManager.dayKey(new Date());
    this.peakCapitalSol = this.capitalSol;
  }

  static dayKey(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // Reset penghitung harian bila hari berganti (dipanggil tiap tick).
  rollDay(now = new Date()) {
    const k = RiskManager.dayKey(now);
    if (k !== this.dayKey) {
      this.dayKey = k;
      this.tradesToday = 0;
      this.pnlTodaySol = 0;
    }
  }

  canOpen() {
    return this.openCount < this.maxOpen;
  }

  // Total posisi terbuka tidak boleh melebihi modal awal (startCapitalSol).
  // Contoh: modal 1 SOL, entry 0,2 SOL -> maks 5 posisi terbuka (di samping
  // batas maxOpen). Bila entry baru akan melampaui modal, tolak.
  canOpenWithSize(sizeSol) {
    return this.canOpen() && this.openCapitalSol + sizeSol <= this.startCapitalSol + 1e-9;
  }

  onOpen(sizeSol = 0) {
    this.openCount += 1;
    this.openCapitalSol += sizeSol;
  }

  onClose(pnlSol, sizeSol = 0) {
    this.openCount = Math.max(0, this.openCount - 1);
    this.openCapitalSol = Math.max(0, this.openCapitalSol - sizeSol);
    this.tradesToday += 1;
    this.pnlTodaySol += pnlSol;
    this.capitalSol += pnlSol;
    if (this.capitalSol > this.peakCapitalSol) this.peakCapitalSol = this.capitalSol;
  }

  // Daily loss cap (bila diset di config; default null = tidak aktif).
  // Berbeda dengan kill switch: ini hanya menolak ENTRY baru, tidak menutup posisi.
  dailyLossBreached() {
    const cap = this.cfg.risk.daily_loss_cap_sol;
    if (!cap) return false;
    return this.pnlTodaySol <= -Math.abs(cap);
  }

  snapshot() {
    return {
      capitalSol: this.capitalSol,
      startCapitalSol: this.startCapitalSol,
      peakCapitalSol: this.peakCapitalSol,
      openCount: this.openCount,
      openCapitalSol: this.openCapitalSol,
      maxOpen: this.maxOpen,
      tradesToday: this.tradesToday,
      pnlTodaySol: this.pnlTodaySol,
      dayKey: this.dayKey,
    };
  }
}
