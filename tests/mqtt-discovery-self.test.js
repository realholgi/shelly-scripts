import assert from "node:assert/strict";
import test from "node:test";
import { createShellyRuntime } from "./shelly-test-harness.js";

const scriptName = "mqtt-discovery-self.shelly.js";
const mac = "b8d62ef00f42";
const deviceInfo = {
    name: "Test Shelly",
    mac: "B8:D6:2E:F0:0F:42",
    app: "PM 3",
    model: "SNSPM-001X8",
    ver: "1.1.0",
    gen: 2
};

function createDiscoveryRuntime(componentStatus, options = {}) {
    let rpcResults = new Map([
        ["SensorAddon.GetPeripherals", () => [options.peripherals || {}, 0, ""]]
    ]);
    return createShellyRuntime(scriptName, {
        mqttConnected: false,
        deviceInfo: options.deviceInfo || deviceInfo,
        rpcResults: rpcResults,
        transform: options.transform,
        componentStatus: function (topic) {
            let status = componentStatus(topic);
            if (status !== undefined) return status;
            if (topic === "mqtt") return { topic_prefix: "shelly-test" };
            if (topic === "wifi") return { sta_ip: "192.168.1.42" };
            return null;
        },
        componentConfig: function (topic) {
            let customConfig = options.componentConfig ? options.componentConfig(topic) : undefined;
            if (customConfig !== undefined) return customConfig;
            if (topic === "switch:0") return { name: "Front door" };
            if (topic === "temperature:0") return { tC: { }, tF: { } };
            if (topic === "em:0") {
                return {
                    a_current: { },
                    a_voltage: { },
                    a_act_power: { },
                    a_act_energy: { }
                };
            }
            if (topic === "mqtt") return { topic_prefix: "shelly-test" };
            return null;
        }
    });
}

function runDiscoveryCycle(runtime) {
    runtime.setMqttConnected(true);
    runtime.runTimers(8, function (timer) { return timer.interval === 500; });
}


test("publishes switch and temperature discovery with device identity", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "switch") return null;
        if (topic === "switch:0") return { output: false };
        if (topic === "temperature") return null;
        if (topic === "temperature:0") return { tC: 21, tF: 69.8 };
        return undefined;
    });

    runDiscoveryCycle(runtime);

    let switchPayload = runtime.entityPayload(
        "homeassistant/switch/" + mac + "/switch0-output/config"
    );
    assert.deepEqual(switchPayload, {
        name: "Front door Switch",
        uniq_id: mac + "_switch0_output",
        stat_t: "shelly-test/status/switch:0",
        val_tpl: "{{ 'on' if value_json.output else 'off' }}",
        dev_cla: "switch",
        cmd_t: "shelly-test/command/switch:0",
        pl_on: "on",
        pl_off: "off",
        dev: {
            name: "Test Shelly",
            ids: [mac],
            cns: [["mac", mac]],
            mf: "Shelly",
            mdl: "Shelly PM 3",
            mdl_id: "SNSPM-001X8",
            sw: "1.1.0",
            hw: "gen 2",
            cu: "http://192.168.1.42"
        }
    });

    let temperaturePayload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/temperature0-tC/config"
    );
    assert.equal(temperaturePayload.name, "Temperature");
    assert.equal(temperaturePayload.unit_of_meas, "°C");
    assert.equal(temperaturePayload.val_tpl, "{{ value_json.tC }}");
    assert.equal(
        runtime.publishes.some(function (publish) {
            return publish.topic === "homeassistant/sensor/" + mac + "/temperature0-tC/config" &&
                publish.payload === "";
        }),
        false
    );
});

test("reports energy phases, disables minor entities, and publishes initial data", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "em") return null;
        if (topic === "em:0") return {
            a_act_power: 6,
            a_voltage: 231,
            a_current: 0.03,
            a_act_energy: { total: 20 }
        };
        return undefined;
    });

    runDiscoveryCycle(runtime);

    let powerPayload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/em0-a_act_power/config"
    );
    assert.equal(powerPayload.name, "Active Power A");
    assert.equal(powerPayload.stat_cla, "measurement");

    let energyPayload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/em0-a_act_energy/config"
    );
    assert.equal(energyPayload.dev_cla, "energy");
    assert.equal(energyPayload.stat_cla, "total_increasing");
    assert.equal(energyPayload.val_tpl, "{{ value_json.a_act_energy }}");

    let voltagePayload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/em0-a_voltage/config"
    );
    assert.equal(voltagePayload.en, false);

    let dataPublishes = runtime.publishes.filter(function (publish) {
        return publish.topic === "shelly-test/status/em:0";
    });
    assert.ok(dataPublishes.length >= 1);
    assert.equal(dataPublishes[0].retain, true);
    assert.equal(JSON.parse(dataPublishes[0].payload).a_act_power, 6);
});

test("discovers temperature addon entities and uses configured display precision", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "temperature:100") return { tC: 22.1 };
        return undefined;
    }, {
        peripherals: {
            addon: {
                "temperature:100": { }
            }
        }
    });

    runDiscoveryCycle(runtime);

    let payload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/temperature100-tC/config"
    );
    assert.equal(payload.name, "Addon Temperature 1");
    assert.equal(payload.sug_dsp_prc, 2);
});

test("cancels stale discovery work after MQTT disconnect", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "switch") return null;
        if (topic === "switch:0") return { output: false };
        if (topic === "switch:1") return { output: false };
        return undefined;
    });

    runtime.setMqttConnected(true);
    runtime.runTimers(1, function (timer) { return timer.interval === 500; });
    let publishedBeforeDisconnect = runtime.discoveryPublishes().length;

    runtime.fireDisconnect();
    let timersAfterDisconnect = runtime.timers();
    assert.equal(
        timersAfterDisconnect.filter(function (timer) {
            return timer.interval === 500;
        }).length,
        0
    );

    runtime.setMqttConnected(true);
    assert.equal(runtime.discoveryPublishes().length, publishedBeforeDisconnect);
});

test("discovers positional covers with tilt controls", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "cover") return null;
        if (topic === "cover:0") return {
            state: "open",
            pos_control: true,
            current_pos: 25,
            slat_pos: 50
        };
        return undefined;
    }, {
        componentConfig: function (topic) {
            if (topic === "cover:0") return { slat: { enable: true } };
            return undefined;
        }
    });

    runDiscoveryCycle(runtime);

    let payload = runtime.entityPayload(
        "homeassistant/cover/" + mac + "/cover0-state/config"
    );
    assert.equal(payload.cmd_t, "shelly-test/command/cover:0");
    assert.equal(payload.pos_t, "shelly-test/status/cover:0");
    assert.equal(payload.set_pos_tpl, "pos,{{ position }}");
    assert.equal(payload.tilt_cmd_tpl, "slat_pos,{{ tilt_position }}");
    assert.equal(payload.tilt_status_tpl, "{{ value_json.slat_pos }}");
});

test("keeps input-only device entities enabled", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "input") return null;
        if (topic === "input:0") return { state: true };
        return undefined;
    });

    runDiscoveryCycle(runtime);

    let payload = runtime.entityPayload(
        "homeassistant/binary_sensor/" + mac + "/input0-state/config"
    );
    assert.equal(payload.en, undefined);
    assert.equal(payload.pl_on, true);
    assert.equal(payload.pl_off, false);
});

test("reruns discovery after an MQTT configuration change", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "switch") return null;
        if (topic === "switch:0") return { output: false };
        return undefined;
    });

    runDiscoveryCycle(runtime);
    let publishesBefore = runtime.discoveryPublishes().length;

    runtime.fireConfigChanged("mqtt", false);
    runtime.runTimers(8, function (timer) { return timer.interval === 500; });

    assert.ok(runtime.discoveryPublishes().length > publishesBefore);
});

test("uses the configured fake MAC and default identity when custom names are disabled", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "switch") return null;
        if (topic === "switch:0") return { output: false };
        return undefined;
    }, {
        transform: function (source) {
            return source
                .replace("device: true", "device: false")
                .replace('fake_macaddress: ""', 'fake_macaddress: "00:11:22:33:44:55"');
        }
    });

    runDiscoveryCycle(runtime);

    let payload = runtime.entityPayload(
        "homeassistant/switch/001122334455/switch0-output/config"
    );
    assert.equal(payload.dev.name, "001122334455-PM 3");
    assert.deepEqual(payload.dev.ids, ["001122334455"]);
});

test("does not restart discovery for ignored configuration changes", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "switch") return null;
        if (topic === "switch:0") return { output: false };
        return undefined;
    });

    runDiscoveryCycle(runtime);
    let publishesBefore = runtime.discoveryPublishes().length;

    runtime.fireConfigChanged("switch", true);
    runtime.runTimers(8, function (timer) { return timer.interval === 500; });

    assert.equal(runtime.discoveryPublishes().length, publishesBefore);
});

test("uses the total field for returned phase energy discovery", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "em") return null;
        if (topic === "em:0") return { a_act_ret_energy: { total: 12 } };
        return undefined;
    });

    runDiscoveryCycle(runtime);

    let payload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/em0-a_act_ret_energy/config"
    );
    assert.equal(payload.dev_cla, "energy");
    assert.equal(payload.stat_cla, "total_increasing");
    assert.equal(payload.val_tpl, "{{ value_json.a_act_ret_energy }}");
});

test("cleans only obsolete output domains before publishing an alternate light entity", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "switch") return null;
        if (topic === "switch:0") return { output: true };
        return undefined;
    }, {
        componentConfig: function (topic) {
            if (topic === "sys") {
                return { ui_data: { consumption_types: ["light"] } };
            }
            return undefined;
        }
    });

    runDiscoveryCycle(runtime);

    let suffix = "/" + mac + "/switch0-output/config";
    let cleanupPublishes = runtime.publishes.filter(function (publish) {
        return publish.topic.endsWith(suffix) && publish.payload === "";
    });
    assert.deepEqual(
        cleanupPublishes.map(function (publish) { return publish.topic.split("/")[1]; }).sort(),
        ["cover", "switch"]
    );

    let payload = runtime.entityPayload("homeassistant/light" + suffix);
    assert.equal(payload.cmd_t, "shelly-test/command/switch:0");
    assert.equal(payload.dev_cla, "light");
});

test("publishes configured component status on the periodic refresh timer", function () {
    let runtime = createDiscoveryRuntime(function () {
        return undefined;
    });

    runtime.setMqttConnected(true);
    runtime.runTimers(8, function (timer) { return timer.interval === 500; });
    runtime.runTimers(1, function (timer) { return timer.interval === 60000; });

    let publish = runtime.publishes.find(function (value) {
        return value.topic === "shelly-test/status/wifi";
    });
    assert.equal(publish.qos, 1);
    assert.equal(publish.retain, true);
    assert.deepEqual(JSON.parse(publish.payload), { sta_ip: "192.168.1.42" });
});

test("keeps retained binary input status current after discovery", function () {
    let state = false;
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "input:100") return { id: 100, state: state };
    }, { peripherals: { digital_in: { "input:100": {} } } });

    runDiscoveryCycle(runtime);
    runtime.publishes.length = 0;
    for (state of [true, false]) {
        runtime.fireStatusChanged("input:100", { state: state });
    }
    runtime.fireStatusChanged("input:100", { id: 100 });
    runtime.fireStatusChanged("switch:0", { output: true });

    assert.deepEqual(runtime.publishes.map(function (publish) {
        return [publish.topic, JSON.parse(publish.payload), publish.qos, publish.retain];
    }), [
        ["shelly-test/status/input:100", { id: 100, state: true }, 1, true],
        ["shelly-test/status/input:100", { id: 100, state: false }, 1, true]
    ]);
});

test("publishes total returned active energy every second on Pro 3EM", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "emdata:0") return { total_act: 500.1, total_act_ret: 123.45 };
        return undefined;
    }, {
        deviceInfo: { ...deviceInfo, app: "Pro3EM" }
    });

    runtime.setMqttConnected(true);
    runtime.runTimers(1, function (timer) { return timer.interval === 1000; });

    let publish = runtime.publishes.find(function (value) {
        return value.topic === "shelly-test/status/emdata:0";
    });
    assert.equal(publish.qos, 1);
    assert.equal(publish.retain, true);
    assert.deepEqual(JSON.parse(publish.payload), { total_act: 500.1, total_act_ret: 123.45 });
});

test("does not publish incomplete emdata status on Pro 3EM", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "emdata:0") return { total_act: 500.1 };
        return undefined;
    }, {
        deviceInfo: { ...deviceInfo, app: "Pro3EM" }
    });

    runtime.setMqttConnected(true);
    runtime.runTimers(1, function (timer) { return timer.interval === 1000; });

    assert.equal(
        runtime.publishes.some(function (publish) {
            return publish.topic === "shelly-test/status/emdata:0";
        }),
        false
    );
});

test("does not create the emdata timer on other devices", function () {
    let runtime = createDiscoveryRuntime(function () {
        return undefined;
    });

    runtime.setMqttConnected(true);
    runtime.runTimers(1, function (timer) { return timer.interval === 1000; });

    assert.equal(
        runtime.publishes.some(function (value) {
            return value.topic === "shelly-test/status/emdata:0";
        }),
        false
    );
});

test("discovers only Fahrenheit values when configured for Fahrenheit", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "temperature") return null;
        if (topic === "temperature:0") return { tC: 21, tF: 69.8 };
        return undefined;
    }, {
        transform: function (source) {
            return source.replace('temperature_unit: "C"', 'temperature_unit: "F"');
        }
    });

    runDiscoveryCycle(runtime);

    let payload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/temperature0-tF/config"
    );
    assert.equal(payload.unit_of_meas, "°F");
    assert.equal(payload.val_tpl, "{{ value_json.tF }}");
    assert.equal(
        runtime.entityPayload("homeassistant/sensor/" + mac + "/temperature0-tC/config"),
        null
    );
});

test("uses configured custom units for extended voltage inputs", function () {
    let runtime = createDiscoveryRuntime(function (topic) {
        if (topic === "input") return null;
        if (topic === "input:0") return { xvoltage: 24000 };
        return undefined;
    }, {
        componentConfig: function (topic) {
            if (topic === "input:0") return { xvoltage: { unit: "mV" } };
            return undefined;
        }
    });

    runDiscoveryCycle(runtime);

    let payload = runtime.entityPayload(
        "homeassistant/sensor/" + mac + "/input0-xvoltage/config"
    );
    assert.equal(payload.name, "X-Voltage");
    assert.equal(payload.unit_of_meas, "mV");
});

test("does not publish periodic component status while MQTT is disconnected", function () {
    let runtime = createDiscoveryRuntime(function () {
        return undefined;
    });

    runtime.runTimers(1, function (timer) { return timer.interval === 60000; });

    assert.equal(
        runtime.publishes.filter(function (publish) {
            return publish.topic === "shelly-test/status/wifi";
        }).length,
        0
    );
});