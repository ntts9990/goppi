# Reproduce the independent R reference in docs/STATISTICS_CROSS_LANGUAGE_V0_DRAFT.md.
# Requires R 4.5.2 and PropCIs 0.3-0. No product runtime calls this script.
suppressPackageStartupMessages(library(PropCIs))
suppressPackageStartupMessages(library(jsonlite))
stopifnot(as.character(packageVersion("PropCIs")) == "0.3.0")
stopifnot(as.character(packageVersion("jsonlite")) == "2.0.0")

vectors <- list(
  balanced = c(fail_fail = 18, fail_pass = 12, pass_fail = 2, pass_pass = 18),
  concordant = c(fail_fail = 25, fail_pass = 0, pass_fail = 0, pass_pass = 25),
  regression = c(fail_fail = 2, fail_pass = 0, pass_fail = 16, pass_pass = 2),
  twelve = c(fail_fail = 4, fail_pass = 3, pass_fail = 1, pass_pass = 4)
)

cat("R:", R.version.string, "\n")
cat("PropCIs:", as.character(packageVersion("PropCIs")), "\n")
cat("jsonlite:", as.character(packageVersion("jsonlite")), "\n")
for (name in names(vectors)) {
  cells <- vectors[[name]]
  n <- sum(cells)
  d <- cells[["fail_pass"]] + cells[["pass_fail"]]
  confidence <- if (name == "twelve") 0.9 else 0.95
  # scoreci.mp reports c-b. Its b is Goppi pass_fail, and c is fail_pass.
  interval <- scoreci.mp(
    b = cells[["pass_fail"]], c = cells[["fail_pass"]],
    n = n, conf.level = confidence
  )$conf.int
  exact <- if (d == 0) 1 else binom.test(
    cells[["fail_pass"]], d, p = 0.5, alternative = "greater"
  )$p.value
  mid <- if (d == 0) 1 else exact - 0.5 * dbinom(cells[["fail_pass"]], d, 0.5)
  cat(sprintf(
    "%s n=%d delta=%.17g level=%.2f low=%.17g high=%.17g exact=%.17g mid=%.17g\n",
    name, n, (cells[["fail_pass"]] - cells[["pass_fail"]]) / n,
    confidence, interval[[1]], interval[[2]], exact, mid
  ))
}
cat("holm:", paste(sprintf("%.17g", p.adjust(c(0.01, 0.03, 0.03, 1), method = "holm")), collapse = ","), "\n")
cat("rare_zero_upper:", sprintf("%.17g", binom.test(0, 20, alternative = "less", conf.level = 0.95)$conf.int[[2]]), "\n")
cat("rare_four_upper:", sprintf("%.17g", binom.test(4, 20, alternative = "less", conf.level = 0.95)$conf.int[[2]]), "\n")

for (file in c("common-12-v1.json", "common-13-v1.json", "common-zeros-v1.json", "common-negative-v1.json",
               "common-threshold-equal-v1.json", "common-threshold-below-v1.json")) {
  common <- fromJSON(file.path("fixtures/statistics-contract", file), simplifyVector = FALSE)
  case_ids <- vapply(common$input$cases, function(item) item$case_id, character(1))
  stopifnot(identical(case_ids, sort(case_ids, method = "radix")))
  differences <- vapply(common$input$cases, function(item) item$candidate$value - item$baseline$value, numeric(1))
  indices <- lapply(common$policy$bootstrap_indices, function(row) as.integer(unlist(row)) + 1L)
  stopifnot(all(vapply(indices, function(row) length(row) == length(differences) &&
    all(row >= 1L & row <= length(differences)), logical(1))))
  replicates <- vapply(indices, function(row) mean(differences[row]), numeric(1))
  interval <- unname(quantile(replicates, probs = c(common$policy$alpha / 2, 1 - common$policy$alpha / 2), type = 7))
  signs <- if (length(differences) <= 12) {
    as.matrix(expand.grid(rep(list(c(-1, 1)), length(differences))))
  } else {
    do.call(rbind, lapply(common$policy$sign_vectors, function(row) as.integer(unlist(row))))
  }
  observed <- abs(sum(differences))
  extreme <- sum(abs(as.vector(signs %*% differences)) >= observed)
  p_value <- if (length(differences) <= 12) extreme / nrow(signs) else (extreme + 1) / (nrow(signs) + 1)
  decision <- if (p_value <= common$policy$alpha) "reject_null" else "retain_null"
  direction <- if (sum(differences) > 0) "positive" else if (sum(differences) < 0) "negative" else "zero"
  stopifnot(isTRUE(all.equal(mean(differences), common$expected$effect, tolerance = 1e-12)))
  stopifnot(isTRUE(all.equal(interval[[1]], common$expected$interval$low, tolerance = 1e-12)))
  stopifnot(isTRUE(all.equal(interval[[2]], common$expected$interval$high, tolerance = 1e-12)))
  stopifnot(isTRUE(all.equal(p_value, common$expected$test$p_value, tolerance = 1e-12)))
  stopifnot(identical(as.integer(extreme), as.integer(common$expected$test$extreme)))
  stopifnot(identical(decision, common$expected$test$test_decision))
  stopifnot(identical(direction, common$expected$direction))
  cat(sprintf("%s n=%d effect=%.17g bootstrap=%d low=%.17g high=%.17g sign_extreme=%d sign_total=%d p=%.17g\n",
    file, length(differences), mean(differences), length(replicates), interval[[1]], interval[[2]],
    extreme, nrow(signs), p_value))
}
