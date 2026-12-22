// This file extends the AdapterConfig type from "@iobroker/types"

// Augment the globally declared type ioBroker.AdapterConfig
declare global {
	namespace ioBroker {
		interface AdapterConfig {
			devices: {
				userDefinedName?: string;
				host: string;
				pollWhenOff: boolean;
				externalPower?: boolean;
				powerStateId?: string;
				energyStateId?: string;
				energyUnit?: "" | "Wh" | "kWh" | "MWh";
			}[];
			apiTimeout: number;
			pollInterval1: number;
			pollInterval2: number;
			externalValueMaxAge?: number;
		}
	}
}

// This is required so the above AdapterConfig is found by TypeScript / type checking
export {};