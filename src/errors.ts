/** Exit code 1 is reserved for "the diagrams failed the gate"; everything else that goes wrong is 2 */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = 2,
  ) {
    super(message);
    this.name = "CliError";
  }
}
