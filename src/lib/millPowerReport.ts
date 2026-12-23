/**
 * Result of reading the power value from one Mill /control-status poll.
 *
 * This small contract keeps the Mill API device independent from the consumption calculation.
 */
export interface MillPowerReport {
	/** Power value in watts, undefined when the response did not contain a valid number. */
	power: number | undefined;
	/** Whether the /control-status request failed. */
	failed?: boolean;
	/** Whether polling was suspended after the response; the reported value is still used unchanged. */
	suspended?: boolean;
}
