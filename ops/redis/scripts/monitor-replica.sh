#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
	echo "run as root" >&2
	exit 1
fi

REDISCLI_AUTH=$(< /etc/letletme-redis/admin.secret)
export REDISCLI_AUTH
redis_cli=(redis-cli -h 127.0.0.1 -p 6379 --no-auth-warning)
max_replication_offset_lag_bytes=${REDIS_MAX_REPLICATION_OFFSET_LAG_BYTES:-1048576}
replica_probe_timeout_seconds=${REDIS_REPLICA_PROBE_TIMEOUT_SECONDS:-3}
[[ $replica_probe_timeout_seconds =~ ^[1-9][0-9]*$ ]] || {
	echo "REDIS_REPLICA_PROBE_TIMEOUT_SECONDS must be a positive integer" >&2
	exit 1
}
replication=$("${redis_cli[@]}" INFO replication)
persistence=$("${redis_cli[@]}" INFO persistence)
memory=$("${redis_cli[@]}" INFO memory)

field() {
	local name=$1 input=$2
	sed -n "s/^${name}://p" <<<"$input" | tr -d '\r'
}

primary_replica_targets() {
	local input=$1
	local connected master_offset
	[[ $(field role "$input") == master ]] || return 1
	connected=$(field connected_slaves "$input")
	master_offset=$(field master_repl_offset "$input")
	[[ $connected =~ ^[0-9]+$ && $connected -gt 0 ]] || return 1
	[[ $master_offset =~ ^[0-9]+$ ]] || return 1
	[[ $max_replication_offset_lag_bytes =~ ^[0-9]+$ ]] || return 1

	local count=0 line host port state lag replica_offset
	while IFS= read -r line; do
		host=$(sed -n 's/.*ip=\([^,]*\).*/\1/p' <<<"$line" | tr -d '\r')
		port=$(sed -n 's/.*port=\([^,]*\).*/\1/p' <<<"$line" | tr -d '\r')
		state=$(sed -n 's/.*state=\([^,]*\).*/\1/p' <<<"$line" | tr -d '\r')
		lag=$(sed -n 's/.*lag=\([^,]*\).*/\1/p' <<<"$line" | tr -d '\r')
		replica_offset=$(sed -n 's/.*offset=\([^,]*\).*/\1/p' <<<"$line" | tr -d '\r')
		[[ $host =~ ^[A-Za-z0-9_.:-]+$ && $port =~ ^[0-9]+$ && $port -gt 0 && $port -le 65535 ]] || return 1
		[[ $state == online && $lag =~ ^[0-9]+$ && $lag -le 30 && $replica_offset =~ ^[0-9]+$ ]] || return 1
		(( master_offset >= replica_offset && master_offset - replica_offset <= max_replication_offset_lag_bytes )) || return 1
		printf '%s %s\n' "$host" "$port"
		count=$((count + 1))
	done < <(grep -E '^slave[0-9]+:' <<<"$input" || true)
	[[ $count -eq $connected ]]
}

probe_read_only() {
	local host=$1 port=$2 attempt output
	for (( attempt = 1; attempt <= 3; attempt++ )); do
		if output=$(timeout "${replica_probe_timeout_seconds}s" redis-cli -h "$host" -p "$port" --no-auth-warning --raw CONFIG GET replica-read-only 2>/dev/null); then
			[[ $output == $'replica-read-only\nyes' || $output == $'replica-read-only\n1' ]] || return 1
			return 0
		elif [[ $? != 124 ]]; then
			return 1
		fi
	done
	return 124
}

role=$(field role "$replication")
connected_slaves=$(field connected_slaves "$replication")
link=$(field master_link_status "$replication")
last_io=$(field master_last_io_seconds_ago "$replication")
read_only=$(field slave_read_only "$replication")
syncing=$(field master_sync_in_progress "$replication")
offset=$(field slave_repl_offset "$replication")
aof_status=$(field aof_last_bgrewrite_status "$persistence")
rdb_status=$(field rdb_last_bgsave_status "$persistence")
used_memory=$(field used_memory "$memory")
available_bytes=$(df --output=avail -B1 /var/lib/redis | tail -n 1 | tr -d ' ')

[[ $aof_status == ok ]] || exit 1
[[ $rdb_status == ok ]] || exit 1
[[ $available_bytes =~ ^[0-9]+$ ]] || exit 1

if [[ $role == slave ]]; then
	# The primary has a separate host disk monitor. Keep the standalone replica guard.
	[[ $available_bytes -ge 5368709120 ]] || exit 1
	[[ $link == up ]] || exit 1
	[[ $last_io =~ ^[0-9]+$ && $last_io -le 30 ]] || exit 1
	[[ $read_only == 1 ]] || exit 1
	[[ $syncing == 0 ]] || exit 1
elif [[ $role == master ]]; then
	# Check every local invariant first. Only a timeout can be retried.
	targets=$(primary_replica_targets "$replication") || exit 1
	timed_out=0
	while read -r host port; do
		probe_read_only "$host" "$port" || {
			[[ $? == 124 ]] || exit 1
			timed_out=1
		}
	done <<<"$targets"

	# A delayed reply must not certify a detached or lagging replica.
	current=$("${redis_cli[@]}" INFO replication) || exit 1
	current_targets=$(primary_replica_targets "$current") || exit 1
	[[ $current_targets == "$targets" ]] || exit 1
	if (( timed_out )); then
		echo "Redis replica read-only verification timed out" >&2
		exit 124
	fi
else
	echo "Redis replication topology has unsupported role: $role" >&2
	exit 1
fi

if [[ $role == master ]]; then
	link=primary
	last_io_json=null
	offset_json=null
	connected_slaves_json=$connected_slaves
else
	last_io_json=$last_io
	offset_json=$offset
	connected_slaves_json=0
fi
printf '{"event":"redis_replication_health","role":"%s","link":"%s","lastIoSeconds":%s,"offset":%s,"connectedReplicas":%s,"usedMemory":%s,"availableDiskBytes":%s}\n' \
	"$role" "$link" "$last_io_json" "$offset_json" "$connected_slaves_json" "$used_memory" "$available_bytes"
