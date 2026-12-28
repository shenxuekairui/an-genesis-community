package org.angenesis.eln.session;

import java.io.IOException;
import org.angenesis.eln.BuildConfig;

/** One immutable build decision for sign-in, offline ownership and delivery. */
final class DeviceEndpoint {
    private final String partition;
    private final FixedServiceOrigin fixed;

    private DeviceEndpoint(String partition, FixedServiceOrigin fixed) {
        this.partition = partition;
        this.fixed = fixed;
    }

    static DeviceEndpoint configured() throws IOException {
        return fromBuildConfig(BuildConfig.DEBUG, BuildConfig.INSTANCE_ID, BuildConfig.FIXED_API_ORIGIN,
            BuildConfig.DEV_API_ORIGIN, BuildConfig.DEV_CERT_BASE64, BuildConfig.DEV_HEALTH_URL);
    }

    static DeviceEndpoint fromBuildConfig(boolean debug, String instance, String origin,
            String devOrigin, String devCertificate, String devHealth) throws IOException {
        if (debug) {
            if ("".equals(origin) && "https://localhost:18443".equals(devOrigin) &&
                devCertificate != null && !devCertificate.isEmpty() && instance != null &&
                instance.matches("dev-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) {
                return new DeviceEndpoint(instance, null);
            }
        } else if ("".equals(devOrigin) && "".equals(devCertificate) && "".equals(devHealth)) {
            var service = FixedServiceOrigin.fromBuildConfig(false, origin, instance);
            return new DeviceEndpoint(service.partitionId(), service);
        }
        throw new IOException("DEVICE_UNCONFIGURED");
    }

    String partitionId() { return partition; }
    FixedServiceOrigin fixed() { return fixed; }
}
