{%
	// reject the config if there is no valid upstream configuration
	if (!state.uuid) {
		state.strict = true;
		error('Configuration must contain a valid UUID. Rejecting whole file');
		return;
	}

	include('admin_ui.uc');

	// reject the config if there is no valid upstream configuration
	let upstream;
	for (let i, interface in state.interfaces) {
		if (interface.role != 'upstream')
			continue;
		upstream = interface;
	}

	if (!upstream) {
		state.strict = true;
		error('Configuration must contain at least one valid upstream interface. Rejecting whole file');
		return;
	}

	for (let i, interface in state.interfaces)
		interface.index = i;

	/* reserve all ieee8021x ports */
	for (let i, interface in state.interfaces) {
		let ports = ethernet.lookup_by_select_ports(interface.ieee8021x_ports);
		for (let port in ports)
			ethernet.reserve_port(port);
	}

	/* find out which vlans are used and which should be assigned dynamically */
	let vlans = [];
	for (let i, interface in state.interfaces)
		if (ethernet.has_vlan(interface))
			push(vlans, interface.vlan.id);
		else
			interface.vlan = { id: 0};

	// populate the broad-band profile if present. This needs to happen after the default vlans 
	// and before the dynamic vlan are assigned
	let profile = local_profile.get();
	if (profile && profile.broadband)
		include('broadband.uc', { broadband: profile.broadband });

	let vid = 4090;
	function next_free_vid() {
		while (index(vlans, vid) >= 0)
			vid--;
		return vid--;
	}

	/* dynamically assign vlan ids to all interfaces that have none yet */
	for (let i, interface in state.interfaces) {
		if (!interface.vlan.id)
			interface.vlan.dyn_id = next_free_vid();
		if (interface.ieee8021x_ports)
			interface.dot1x_vlan = next_free_vid();
	}

	/* dynamically assign vlans to all swconfig ports */
	let swconfig = false;
	for (let k, port in ethernet.ports) {
		if (port.swconfig == null)
			continue;
		port.vlan = next_free_vid();
		port.switch = capab.switch_ports[port.netdev];
		port.netdev += '.' + port.vlan;
		swconfig = true;
	}

	if (swconfig) {
		ethernet.swconfig = {};
		for (let k, port in ethernet.ports) {
			if (!port.switch)
				continue;
			ethernet.swconfig[port.netdev] = port;
		}
	}

	/* map netdev names back to logical port names, for diagnostics */
	let port_names = {};
	for (let name, port in ethernet.ports)
		port_names[port.netdev] = name;

	/* reject config if a wired port is used twice in un-tagged mode. this has to run
	 * after the swconfig port netdevs above have been resolved, as the port lookup
	 * depends on them.
	 */
	let untagged_ports = [];
	let upstream_ports = [];
	let upstream_physical_ports = {};
	for (let i, interface in state.interfaces) {
		if (interface.role != 'upstream')
			continue;
		/* A tagged swconfig upstream can render under a different netdev name. */
		for (let port in keys(ethernet.lookup_by_interface_vlan(interface, true)))
			upstream_physical_ports[port] = true;
		let eth_ports = ethernet.lookup_by_interface_vlan(interface);
		for (let port in keys(eth_ports)) {
			/* Every port an upstream touches is off-limits to a downstream,
			 * whatever the tag state. 'up' and 'down' are separate bridge
			 * devices, so a port named by both is enslaved to whichever is
			 * applied last - always 'down' - starving the uplink. Tagging does
			 * not make the sharing work, it only changes which claim is inert.
			 */
			if (!(port in upstream_ports))
				push(upstream_ports, port);

			/* Duplicate detection is a separate question and stays un-tagged
			 * only: two upstreams tagged on one port are legitimate trunking,
			 * since both land in the same 'up' bridge on different VLANs.
			 */
			if (ethernet.port_vlan(interface, eth_ports[port]))
				continue;
			if (port in untagged_ports) {
				state.strict = true;
				error('duplicate usage of un-tagged ports: ' +
				      (port_names[port] ? port_names[port] + ' (' + port + ')' : port));
				return;
			}
			push(untagged_ports, port);
		}
	}

	/* Publish the upstream claim so lookup_by_interface_vlan() can drop these
	 * ports from downstream lookups. Must stay after the loop above, so the set
	 * is complete before any interface is rendered.
	 */
	ethernet.reserved = upstream_ports;

	/* Reject literal overlaps. Wildcards continue to select available ports. */
	for (let interface in state.interfaces) {
		if (interface.role != 'downstream')
			continue;
		for (let spec in interface.ethernet || []) {
			for (let selector in spec.select_ports || []) {
				if (match(selector, /[*?]/))
					continue;
				let port = ethernet.ports[selector]?.netdev;
				if (!port || !(port in upstream_physical_ports))
					continue;
				state.strict = true;
				error('port %s (%s) is already used by an upstream interface', selector, port);
				return;
			}
		}
	}

	/*
	 * The Morse Micro HaLow (S1G) radio can host one AP-type BSS and one mesh
	 * BSS at the same time, but no more than that. Keep the first SSID seen for
	 * each of the two roles and strip the HaLow band from any further ones,
	 * dropping the SSID altogether if HaLow was its only band.
	 */
	function limit_halow_ssids() {
		let halow_ap = null;
		let halow_mesh = null;

		for (let i, interface in state.interfaces) {
			if (!length(interface.ssids))
				continue;

			let keep = [];

			for (let j, ssid in interface.ssids) {
				let bands = ssid.wifi_bands || [];

				if (!('HaLow' in bands)) {
					push(keep, ssid);
					continue;
				}

				let is_mesh = ssid.bss_mode == 'mesh';
				let taken = is_mesh ? halow_mesh : halow_ap;

				if (!taken) {
					if (is_mesh)
						halow_mesh = ssid;
					else
						halow_ap = ssid;
					push(keep, ssid);
					continue;
				}

				warn('HaLow radio only supports a single %s SSID, ignoring SSID "%s" on interface "%s" (already used by "%s")',
				     is_mesh ? 'mesh' : 'AP', ssid.name || '<unnamed>',
				     interface.name || i, taken.name || '<unnamed>');

				ssid.wifi_bands = filter(bands, band => band != 'HaLow');

				if (length(ssid.wifi_bands))
					push(keep, ssid);
			}

			interface.ssids = keep;
		}
	}

	limit_halow_ssids();

	/* force auto channel if there are any sta interfaces on the radio */
	for (let i, radio in state.radios) {
		if (!radio.channel || radio.channel == 'auto')
			continue;
		let radio_phys = wiphy.lookup_by_band(radio.band);
		let radio_sections = map(radio_phys, p => p.section);
		for (let j, iface in state.interfaces) {
			if (!radio.channel) break;
			for (let s, ssid in (iface.ssids || [])) {
				if (!radio.channel) break;
				if (!(ssid.bss_mode in [ 'sta', 'wds-sta', 'wds-repeater' ]))
					continue;
				for (let band in (ssid.wifi_bands || [])) {
					if (!radio.channel) break;
					for (let phy in wiphy.lookup_by_band(band)) {
						if (phy.section in radio_sections) {
							warn('Forcing Auto-Channel as a STA interface is present on radio%d (%s)', i, radio.band);
							delete radio.channel;
							break;
						}
					}
				}
			}
		}
	}

	include('base.uc');

	if (state.unit)
		include('unit.uc', { location: '/unit', unit: state.unit });

	if (state.timeouts)
		include('timeout.uc', { location: '/timeout', timeout: state.timeouts });

	if (!state.services)
                state.services = {};

	for (let service in services.lookup_services())
		tryinclude('services/' + service + '.uc', {
			location: '/services/' + service,
			[service]: state.services[service] || {}
		});

	if (!state.metrics)
		state.metrics = {};

	let file = fs.open('/etc/events.json', 'r');
	let events = [];
	if (file) {
		try {
			events = json(file.read('all'));
		} catch(e) {

		}
		file.close();
	}
	for (let metric in services.lookup_metrics())
		tryinclude('metric/' + metric + '.uc', {
			location: '/metric/' + metric,
			[metric]: state.metrics[metric] || {},
			events
		});

	if (state.switch)
		tryinclude('switch.uc', {
			location: '/switch/'
		});

	for (let i, ports in state.ethernet)
		include('ethernet.uc', { location: '/ethernet/' + i, ports });
	services.set_enabled("poe", true);

	/* Country codes are ISO 3166-1 alpha-2 and have to be upper case, which is
	   what the driver and hostapd expect. The schema only constrains the
	   length, so reject anything else here and fall back to the device
	   default rather than passing an unusable code down to the driver. */
	function validate_country_codes() {
		for (let i, radio in state.radios) {
			if (!radio.country || match(radio.country, /^[A-Z][A-Z]$/))
				continue;

			warn('Invalid country code "%s" on radio%d (%s), expecting an upper case ISO 3166-1 alpha-2 code, falling back to the default country %s.',
			     radio.country, i, radio.band, default_config.country);
			radio.country = default_config.country;
		}
	}

	/* The regulatory domain is device global, so per radio country codes
	   cannot be honoured. When the radios disagree, fall back all of them to
	   the device default instead of applying whichever rendered last.
	   Compared on the effective code, since a radio without a country of its
	   own still ends up with the device default in radio.uc: a partially
	   configured set of radios diverges just the same as an explicit mismatch.
	   HaLow is not part of the check, radio.uc realigns it on its own, but it
	   follows the fallback once the other radios turn out to disagree. */
	function align_global_country() {
		let seen = {};
		for (let i, radio in state.radios) {
			if (radio.band == 'HaLow')
				continue;
			/* an unset radio inherits the device default in radio.uc */
			let code = radio.country ?? default_config.country;
			seen[code] ??= [];
			push(seen[code], sprintf('radio%d (%s%s)', i, radio.band,
			                         radio.country ? '' : ', default'));
		}

		let codes = sort(keys(seen));
		if (length(codes) < 2)
			return;

		// default_config.country defined in renderer.uc
		let fallback = default_config.country;
		let detail = join(', ', map(codes, code =>
			sprintf("'%s' on %s", code, join('/', seen[code]))));

		warn('Conflicting country codes configured: %s. The regulatory domain is a device global setting, falling back all radios to the default country %s.',
		     detail, fallback);

		for (let radio in state.radios)
			radio.country = fallback;
	}

	validate_country_codes();
	align_global_country();

	for (let i, radio in state.radios)
		include('radio.uc', { location: '/radios/' + i, radio });

	function iterate_interfaces(role) {
		for (let i, interface in state.interfaces) {
			if (interface.role != role)
				continue;
			include('interface.uc', { location: '/interfaces/' + i, interface, vlans });
		}
	}

	iterate_interfaces("upstream");
	iterate_interfaces("downstream");

	for (let name in fs.glob('/usr/share/ucentral/templates/third-party/*.uc')) {
		name = split(fs.basename(name), '.')[0];
		let config = state.third_party ? state.third_party[name] : {};
		tryinclude('third-party/' + name + '.uc', {
			location: '/third-party/' + name,
			[replace(name, '-', '_')]: config
		});
	}

	include('spotfilter.uc');

	if (state.config_raw)
		include("config_raw.uc", { location: '/config_raw', config_raw: state.config_raw });

	latency.write();
	services.set_enabled("bridger", capab.wed ? 'no-restart' : false);
%}
