export const PAIRED_BINARY_VECTORS = [
  {
    id: "all-four-cells",
    pairs: [
      [false, false],
      [false, true],
      [false, true],
      [true, false],
      [true, true],
      [true, true],
    ],
    expected: { failFail: 1, failPass: 2, passFail: 1, passPass: 2, difference: 1 / 6 },
  },
  {
    id: "zero-discordance",
    pairs: [
      [false, false],
      [false, false],
      [true, true],
      [true, true],
    ],
    expected: { failFail: 2, failPass: 0, passFail: 0, passPass: 2, difference: 0 },
  },
  {
    id: "strong-regression",
    pairs: [
      [true, false],
      [true, false],
      [true, false],
      [true, false],
      [true, true],
    ],
    expected: { failFail: 0, failPass: 0, passFail: 4, passPass: 1, difference: -0.8 },
  },
] as const

export const E_BH_VECTORS = [
  { id: "two-rejections", alpha: 0.05, eValuesDescending: [100, 40, 2, 1], rejected: 2 },
  {
    id: "raw-probabilities-are-not-e-values",
    alpha: 0.05,
    eValuesDescending: [0.9, 0.5],
    rejected: 0,
  },
] as const

export const CALIBRATION_TOLERANCES = {
  paired_interval_absolute: 1e-10,
  e_process_log_absolute: 1e-12,
  monte_carlo_type_one_rate: { simulations: 20_000, alpha: 0.05, absolute: 0.008 },
} as const
