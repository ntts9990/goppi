type HostEnvironment = Readonly<{
  readonly CI?: string
  readonly HOME?: string
  readonly GOPPI_CONTAINER_READY?: string
  readonly GOPPI_DOCKER_EXECUTABLE?: string
  readonly GOPPI_GIT_EXECUTABLE?: string
  readonly PATH?: string
  readonly OPENAI_API_KEY?: string
  readonly ANTHROPIC_API_KEY?: string
}>

export function safeHostEnvironment(
  environment: HostEnvironment,
): Readonly<Record<string, string | undefined>> {
  return {
    CI: environment.CI,
    HOME: environment.HOME,
    GOPPI_CONTAINER_READY: environment.GOPPI_CONTAINER_READY,
    // A path, not a secret: the same value the CLI/extension already read straight from
    // process.env to configure the live Docker executor. Forwarding it here lets `doctor`
    // check readiness against the same configured executable the executor will actually use,
    // instead of always falling back to `docker` on PATH regardless of what is configured.
    GOPPI_DOCKER_EXECUTABLE: environment.GOPPI_DOCKER_EXECUTABLE,
    GOPPI_GIT_EXECUTABLE: environment.GOPPI_GIT_EXECUTABLE,
    PATH: environment.PATH,
    OPENAI_API_KEY: environment.OPENAI_API_KEY === undefined ? undefined : "configured",
    ANTHROPIC_API_KEY: environment.ANTHROPIC_API_KEY === undefined ? undefined : "configured",
  }
}
