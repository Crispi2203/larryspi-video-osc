package com.larryspi.videoosc;

import android.content.Context;
import android.net.wifi.WifiManager;

import java.util.HashSet;
import java.util.Set;

/**
 * Mentre s'escolta OSC o timecode Art-Net: la wifi no s'adorm i accepta difusió (broadcast).
 * Cada part («osc», «artnet») diu si ho necessita; els bloquejos es mantenen si n'hi ha alguna.
 */
final class NetLocks {
    private static final Set<String> HOLDERS = new HashSet<>();
    private static WifiManager.MulticastLock multicast;
    private static WifiManager.WifiLock wifi;

    private NetLocks() {
    }

    static synchronized void set(Context ctx, String who, boolean on) {
        if (on) HOLDERS.add(who);
        else HOLDERS.remove(who);
        try {
            WifiManager wm = (WifiManager) ctx.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return;
            if (!HOLDERS.isEmpty()) {
                if (multicast == null) {
                    multicast = wm.createMulticastLock("larryspi-osc");
                    multicast.setReferenceCounted(false);
                }
                if (!multicast.isHeld()) multicast.acquire();
                if (wifi == null) {
                    wifi = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "larryspi-osc");
                    wifi.setReferenceCounted(false);
                }
                if (!wifi.isHeld()) wifi.acquire();
            } else {
                if (multicast != null && multicast.isHeld()) multicast.release();
                if (wifi != null && wifi.isHeld()) wifi.release();
            }
        } catch (Exception ignored) {
            // sense wifi o sense permís: continua funcionant igualment
        }
    }
}
