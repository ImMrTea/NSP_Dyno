/**
 * dynoMath.js - High Precision Vehicle Dynamics & Virtual Dyno Engine
 * Grounded in Virtual Dyno physics formulas with sample-rate-adaptive LOESS smoothing.
 */

const DYNO_FACTORS = {
  dynojet: 1.09,
  mustang: 0.95,
  virtualdyno: 1.00,
  custom: 1.00
};

// Standard constants aligned with Virtual Dyno 1.9.3 standard atmosphere (77 deg F / 25 deg C, 29.835 inHg)
const RHO_AIR = 1.180; // kg/m^3
const SQFT_TO_SQM = 0.092903;
const LBS_TO_KG = 0.45359237;
const INCH_TO_METER = 0.0254;
const WATTS_PER_HP = 745.699872;
const KPA_TO_PSI = 0.1450377;

/**
 * Calculate dyno curves from WOT pull data points
 */
function calculateDyno(pullData, carProfile) {
  if (!pullData || pullData.length < 5) {
    return { error: 'Insufficient pull data' };
  }

  const weightLbs = (carProfile.weightLbs || 3351) +
                    (carProfile.occupantWeightLbs || 0) +
                    (carProfile.extraWeightLbs || 0);
  const massKg = weightLbs * LBS_TO_KG;

  const gearRatio = parseFloat(carProfile.gearRatio) || 1.346;
  const finalDrive = parseFloat(carProfile.finalDrive) || 3.900;
  const totalRatio = gearRatio * finalDrive;

  const tireDiaInches = parseFloat(carProfile.tireDiameterInches) || 24.97;
  const tireCircMeters = tireDiaInches * INCH_TO_METER * Math.PI;

  const Cd = parseFloat(carProfile.dragCoefficient) || 0.33;
  const frontalAreaM2 = (parseFloat(carProfile.frontalAreaSqFt) || 22.20) * SQFT_TO_SQM;

  const dynoType = (carProfile.dynoType || 'dynojet').toLowerCase();
  const dynoFactor = DYNO_FACTORS[dynoType] || parseFloat(carProfile.customDynoFactor) || 1.00;

  const smoothingLevel = Math.max(0, Math.min(10, parseInt(carProfile.smoothing ?? 4, 10)));
  const rpmToV = (rpm) => (rpm / 60) / totalRatio * tireCircMeters;

  // 1. Normalize raw rows & collapse exact duplicate timestamps (dt === 0)
  const dedupT = [];
  for (const pt of pullData) {
    if (pt.t === undefined || isNaN(pt.t) || pt.rpm === undefined || isNaN(pt.rpm)) continue;
    const rpm = Math.max(1, pt.rpm);
    const mapPsi = pt.mapPsi !== undefined && pt.mapPsi !== null
      ? pt.mapPsi
      : (pt.mapKpa ? pt.mapKpa * KPA_TO_PSI : null);
    let boostPsi = pt.boostPsi !== undefined && pt.boostPsi !== null ? pt.boostPsi : null;
    if (boostPsi === null && mapPsi !== null) {
      boostPsi = Math.round((mapPsi - 14.7) * 10) / 10;
    }

    const prev = dedupT[dedupT.length - 1];
    if (prev && Math.abs(pt.t - prev.t) < 1e-5) {
      prev._n++;
      prev.rpm += (rpm - prev.rpm) / prev._n;
      if (boostPsi !== null) {
        prev.boostPsi = prev.boostPsi !== null ? prev.boostPsi + (boostPsi - prev.boostPsi) / prev._n : boostPsi;
      }
      if (pt.lambda !== null && pt.lambda !== undefined) prev.lambda = pt.lambda;
      if (pt.targetLambda !== null && pt.targetLambda !== undefined) prev.targetLambda = pt.targetLambda;
      if (pt.ignition !== null && pt.ignition !== undefined) prev.ignition = pt.ignition;
      if (pt.vvt !== null && pt.vvt !== undefined) prev.vvt = pt.vvt;
      if (pt.tps !== null && pt.tps !== undefined) prev.tps = pt.tps;
      if (pt.oilPressurePsi !== null && pt.oilPressurePsi !== undefined) prev.oilPressurePsi = pt.oilPressurePsi;
      if (pt.iatF !== null && pt.iatF !== undefined) prev.iatF = pt.iatF;
      if (pt.knock !== null && pt.knock !== undefined) prev.knock = Math.max(prev.knock || 0, pt.knock);
    } else {
      dedupT.push({
        t: pt.t,
        rpm,
        tps: pt.tps,
        mapPsi,
        boostPsi,
        lambda: pt.lambda ?? null,
        targetLambda: pt.targetLambda ?? null,
        ignition: pt.ignition ?? null,
        knock: pt.knock ?? 0,
        vvt: pt.vvt ?? null,
        oilPressurePsi: pt.oilPressurePsi ?? null,
        iatF: pt.iatF ?? null,
        _n: 1
      });
    }
  }

  if (dedupT.length < 5) {
    return { error: 'Insufficient pull data' };
  }

  // 2. Collapse stair-stepped duplicate RPM samples from async loggers (e.g. PCLog polling faster than RPM update rate)
  const stepCleaned = [];
  for (let i = 0; i < dedupT.length; i++) {
    const cur = dedupT[i];
    const prev = stepCleaned[stepCleaned.length - 1];
    if (prev && Math.abs(cur.rpm - prev.rpm) < 1e-3 && (cur.t - prev.t) < 0.08) {
      continue;
    }
    stepCleaned.push(cur);
  }
  const basePts = stepCleaned.length >= 8 ? stepCleaned : dedupT;

  // 3. Identify sustained acceleration pull range:
  //    a) Trim initial throttle tip-in flutter (first 1.2s)
  const tStart0 = basePts[0].t;
  let minRpmIdx = 0;
  for (let i = 0; i < basePts.length && (basePts[i].t - tStart0) <= 1.2; i++) {
    if (basePts[i].rpm < basePts[minRpmIdx].rpm) {
      minRpmIdx = i;
    }
  }
  let startIdx = minRpmIdx;
  const minRpmVal = basePts[minRpmIdx].rpm;
  for (let i = minRpmIdx; i < basePts.length && (basePts[i].t - basePts[minRpmIdx].t) <= 0.4; i++) {
    if (basePts[i].rpm <= minRpmVal + 35) {
      startIdx = i;
    }
  }

  //    b) Trim post-peak rev-cut / throttle-close deceleration using 3-point median RPM
  const medRpm = (idx) => {
    const a = basePts[Math.max(startIdx, idx - 1)].rpm;
    const b = basePts[idx].rpm;
    const c = basePts[Math.min(basePts.length - 1, idx + 1)].rpm;
    return a + b + c - Math.min(a, b, c) - Math.max(a, b, c);
  };
  let maxRpmIdx = startIdx;
  let maxMedRpm = -Infinity;
  for (let i = startIdx; i < basePts.length; i++) {
    const mr = medRpm(i);
    if (mr >= maxMedRpm) {
      maxMedRpm = mr;
      maxRpmIdx = i;
    }
  }

  //    c) Trim clutch-in / flat-foot shift free-rev spikes in the final 25% of the pull
  const midSlopes = [];
  for (let i = startIdx + 2; i <= maxRpmIdx; i++) {
    let j = i - 1;
    while (j > startIdx && (basePts[i].t - basePts[j].t) < 0.15) j--;
    const dt = basePts[i].t - basePts[j].t;
    if (dt >= 0.08) {
      const slope = (basePts[i].rpm - basePts[j].rpm) / dt;
      if (slope > 100) midSlopes.push(slope);
    }
  }
  let endIdx = maxRpmIdx;
  if (midSlopes.length >= 6) {
    const core = midSlopes
      .slice(Math.floor(midSlopes.length * 0.15), Math.ceil(midSlopes.length * 0.80))
      .sort((a, b) => a - b);
    const p75 = core[Math.floor(core.length * 0.75)] || 1500;
    const spikeRate = Math.max(3800, p75 * 2.4);
    const tailStart = startIdx + Math.floor((maxRpmIdx - startIdx) * 0.75);
    for (let i = tailStart; i <= maxRpmIdx; i++) {
      const dt = basePts[maxRpmIdx].t - basePts[i].t;
      const dRpmToEnd = basePts[maxRpmIdx].rpm - basePts[i].rpm;
      if (dt >= 0.02 && dt <= 0.15 && dRpmToEnd >= 140 && (dRpmToEnd / dt) > spikeRate) {
        endIdx = i;
        break;
      }
    }
  }

  const cleanPoints = basePts.slice(startIdx, endIdx + 1).map(p => ({ ...p, v: rpmToV(p.rpm) }));
  if (cleanPoints.length < 5) {
    return { error: 'Not enough clean acceleration data in pull' };
  }

  const tFirst = cleanPoints[0].t;
  const tLast = cleanPoints[cleanPoints.length - 1].t;
  if (tLast - tFirst < 0.4) {
    return { error: 'Pull duration too short for accurate calculation' };
  }

  const telemPoints = dedupT.filter(p => p.t >= tFirst && p.t <= tLast);

  // 4. Sample-rate-adaptive Tricube LOESS Local Linear Regression
  // Adapts bandwidth to logger update interval so 10-20 Hz PC logs and 250-500 Hz ECU logs produce consistent curves
  const dts = [];
  for (let i = 1; i < cleanPoints.length; i++) {
    dts.push(cleanPoints[i].t - cleanPoints[i - 1].t);
  }
  dts.sort((a, b) => a - b);
  const medianDt = dts[Math.floor(dts.length / 2)] || 0.01;

  const baseWindow = 0.24 + smoothingLevel * 0.10;
  const minSamplesWindow = medianDt * (5.5 + smoothingLevel * 1.1);
  const halfWindow = Math.max(baseWindow, minSamplesWindow) / 2;
  const telemHalfWindow = Math.max(medianDt * 2.5, Math.min(halfWindow, 0.12 + smoothingLevel * 0.025));

  const nEval = Math.min(160, Math.max(50, cleanPoints.length));
  const timeSmoothed = [];

  for (let k = 0; k < nEval; k++) {
    const t0 = tFirst + (k / (nEval - 1)) * (tLast - tFirst);

    // Ensure at least 6 distinct RPM samples fall within bandwidth (prevents spikes across USB/serial packet gaps)
    let h = halfWindow;
    const dists = cleanPoints.map(p => Math.abs(p.t - t0)).sort((a, b) => a - b);
    if (dists.length >= 6 && dists[5] * 1.08 > h) {
      h = dists[5] * 1.08;
    }

    let sumW = 0, sumWt = 0, sumWv = 0, sumWtt = 0, sumWtv = 0;
    for (let j = 0; j < cleanPoints.length; j++) {
      const dt = cleanPoints[j].t - t0;
      const u = Math.abs(dt) / h;
      if (u >= 1) continue;
      const w = Math.pow(1 - u * u * u, 3);
      sumW += w;
      sumWt += w * dt;
      sumWv += w * cleanPoints[j].v;
      sumWtt += w * dt * dt;
      sumWtv += w * dt * cleanPoints[j].v;
    }

    if (sumW === 0) continue;

    const denom = sumW * sumWtt - sumWt * sumWt;
    const a = Math.abs(denom) > 1e-12 ? (sumW * sumWtv - sumWt * sumWv) / denom : 0;
    const vSm = Math.abs(denom) > 1e-12 ? (sumWtt * sumWv - sumWt * sumWtv) / denom : (sumWv / sumW);
    const rpmSm = (vSm / tireCircMeters) * totalRatio * 60;

    // Smooth auxiliary telemetry channels over dedicated crisp bandwidth
    let th = telemHalfWindow;
    const tDists = telemPoints.map(p => Math.abs(p.t - t0)).sort((a, b) => a - b);
    if (tDists.length >= 3 && tDists[2] * 1.1 > th) {
      th = tDists[2] * 1.1;
    }

    let swTps = 0, cTps = 0, swBoost = 0, cBoost = 0, swLam = 0, cLam = 0, swTLam = 0, cTLam = 0;
    let swIgn = 0, cIgn = 0, swVvt = 0, cVvt = 0, swOil = 0, cOil = 0, swIat = 0, cIat = 0;

    for (let j = 0; j < telemPoints.length; j++) {
      const p = telemPoints[j];
      const u = Math.abs(p.t - t0) / th;
      if (u >= 1) continue;
      const w = Math.pow(1 - u * u * u, 3);
      if (p.tps !== null && p.tps !== undefined) { swTps += w * p.tps; cTps += w; }
      if (p.boostPsi !== null && p.boostPsi !== undefined) { swBoost += w * p.boostPsi; cBoost += w; }
      if (p.lambda !== null && p.lambda !== undefined) { swLam += w * p.lambda; cLam += w; }
      if (p.targetLambda !== null && p.targetLambda !== undefined) { swTLam += w * p.targetLambda; cTLam += w; }
      if (p.ignition !== null && p.ignition !== undefined) { swIgn += w * p.ignition; cIgn += w; }
      if (p.vvt !== null && p.vvt !== undefined) { swVvt += w * p.vvt; cVvt += w; }
      if (p.oilPressurePsi !== null && p.oilPressurePsi !== undefined) { swOil += w * p.oilPressurePsi; cOil += w; }
      if (p.iatF !== null && p.iatF !== undefined) { swIat += w * p.iatF; cIat += w; }
    }

    timeSmoothed.push({
      t: t0,
      rpm: rpmSm,
      v: vSm,
      a,
      tps: cTps > 0 ? swTps / cTps : 100,
      boostPsi: cBoost > 0 ? swBoost / cBoost : null,
      lambda: cLam > 0 ? swLam / cLam : null,
      targetLambda: cTLam > 0 ? swTLam / cTLam : null,
      ignition: cIgn > 0 ? swIgn / cIgn : null,
      vvt: cVvt > 0 ? swVvt / cVvt : null,
      oilPressurePsi: cOil > 0 ? swOil / cOil : null,
      iatF: cIat > 0 ? swIat / cIat : null
    });
  }

  if (timeSmoothed.length < 3) {
    return { error: 'Failed to smooth telemetry points' };
  }

  // Enforce monotonic RPM sequence for clean 25-RPM grid interpolation
  const monoSmoothed = [timeSmoothed[0]];
  for (let i = 1; i < timeSmoothed.length; i++) {
    if (timeSmoothed[i].rpm > monoSmoothed[monoSmoothed.length - 1].rpm) {
      monoSmoothed.push(timeSmoothed[i]);
    }
  }
  if (monoSmoothed.length < 3) {
    return { error: 'Failed to construct monotonic RPM curve' };
  }

  // 5. Uniform Monotonic 25-RPM Grid Normalization
  const minRpmInPull = monoSmoothed[0].rpm;
  const maxRpmInPull = monoSmoothed[monoSmoothed.length - 1].rpm;
  const margin = (maxRpmInPull - minRpmInPull) > 400 ? 50 : 25;
  const gridStartRpm = Math.ceil((minRpmInPull + margin) / 25) * 25;
  const gridEndRpm = Math.floor((maxRpmInPull - margin) / 25) * 25;

  const curvePoints = [];
  let peakHp = 0;
  let peakHpRpm = 0;
  let peakTorque = 0;
  let peakTorqueRpm = 0;
  let peakBoost = -999;
  let avgLambda = 0;
  let lambdaCount = 0;

  for (let r = gridStartRpm; r <= gridEndRpm; r += 25) {
    let idx = 0;
    while (idx < monoSmoothed.length - 1 && monoSmoothed[idx + 1].rpm < r) {
      idx++;
    }
    const pA = monoSmoothed[idx];
    const pB = monoSmoothed[Math.min(idx + 1, monoSmoothed.length - 1)];

    let frac = 0;
    if (pB.rpm > pA.rpm) {
      frac = Math.max(0, Math.min(1, (r - pA.rpm) / (pB.rpm - pA.rpm)));
    }

    const interp = (key) => {
      if (pA[key] === null || pB[key] === null) return pA[key] ?? pB[key];
      return pA[key] + frac * (pB[key] - pA[key]);
    };

    const curV = interp('v');
    const curA = interp('a');
    const curBoost = interp('boostPsi');
    const curLambda = interp('lambda');
    const curTargetLambda = interp('targetLambda');
    const curIgnition = interp('ignition');
    const curVvt = interp('vvt');
    const curTps = interp('tps');
    const curOil = interp('oilPressurePsi');
    const curIat = interp('iatF');
    const curT = interp('t');

    // Force calculations (Newtons) aligned with Virtual Dyno baseline physics
    const F_accel = massKg * Math.max(0, curA);
    const F_aero = 0.5 * RHO_AIR * Cd * frontalAreaM2 * Math.pow(curV, 2);
    const F_total = F_accel + F_aero;

    // Power in Watts -> WHP scaled by selected dyno factor (Dynojet 1.09x / Mustang 0.95x / Virtual Dyno 1.00x)
    const powerWatts = F_total * curV;
    let whp = (powerWatts / WATTS_PER_HP) * dynoFactor;
    whp = Math.max(0, whp);

    // Torque in lb-ft
    const torqueLbFt = r > 0 ? (whp * 5252) / r : 0;
    const torqueNm = torqueLbFt * 1.355818;
    const powerKw = whp * 0.745699872;

    if (curBoost !== null && curBoost > peakBoost) {
      peakBoost = curBoost;
    }
    if (curLambda !== null && curLambda > 0.4 && curLambda < 1.6) {
      avgLambda += curLambda;
      lambdaCount++;
    }

    if (r >= 2200 && r <= 7800) {
      if (whp > peakHp) {
        peakHp = whp;
        peakHpRpm = r;
      }
      if (torqueLbFt > peakTorque) {
        peakTorque = torqueLbFt;
        peakTorqueRpm = r;
      }
    }

    curvePoints.push({
      t: Math.round(curT * 1000) / 1000,
      rpm: r,
      speedMph: Math.round(curV * 2.23694 * 10) / 10,
      hp: Math.round(whp * 10) / 10,
      torque: Math.round(torqueLbFt * 10) / 10,
      torqueNm: Math.round(torqueNm * 10) / 10,
      kw: Math.round(powerKw * 10) / 10,
      boostPsi: curBoost !== null ? Math.round(curBoost * 10) / 10 : null,
      mapPsi: curBoost !== null ? Math.round((curBoost + 14.7) * 10) / 10 : null,
      lambda: curLambda !== null ? Math.round(curLambda * 1000) / 1000 : null,
      targetLambda: curTargetLambda !== null ? Math.round(curTargetLambda * 1000) / 1000 : null,
      ignition: curIgnition !== null ? Math.round(curIgnition * 10) / 10 : null,
      knock: 0,
      vvt: curVvt !== null ? Math.round(curVvt * 10) / 10 : null,
      tps: Math.round(curTps * 10) / 10,
      oilPressurePsi: curOil !== null ? Math.round(curOil * 10) / 10 : null,
      iatF: curIat !== null ? Math.round(curIat) : null
    });
  }

  return {
    curvePoints,
    peakHp: Math.round(peakHp * 10) / 10,
    peakHpRpm,
    peakTorque: Math.round(peakTorque * 10) / 10,
    peakTorqueRpm,
    peakBoostPsi: peakBoost !== -999 ? Math.round(peakBoost * 10) / 10 : null,
    avgLambda: lambdaCount > 0 ? Math.round((avgLambda / lambdaCount) * 1000) / 1000 : null,
    totalWeightLbs: weightLbs,
    dynoType,
    gear: carProfile.gear || 3,
    startRpm: curvePoints[0]?.rpm || 0,
    endRpm: curvePoints[curvePoints.length - 1]?.rpm || 0,
    durationSec: Math.round((cleanPoints[cleanPoints.length - 1].t - cleanPoints[0].t) * 100) / 100
  };
}

module.exports = {
  calculateDyno,
  DYNO_FACTORS
};
