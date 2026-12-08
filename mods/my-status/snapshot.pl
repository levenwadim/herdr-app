# Claude Code statusLine command: keeps the last turn's model and 5h/7d limits for my-status in
# ~/.claude/herdr-status.json (same shape as Claude Manager's snapshot). Prints nothing.
# Setup, in ~/.claude/settings.json:
#   "statusLine": { "type": "command", "command": "perl \"$HOME/.config/herdr-app/mods/my-status/snapshot.pl\"" }
use strict; use warnings; use JSON::PP;
local $/;
my $d = eval { decode_json(scalar <STDIN>) };
exit 0 unless ref $d eq 'HASH';
my $rl = ref $d->{rate_limits} eq 'HASH' ? $d->{rate_limits} : {};
sub lim { my $l = shift; ref $l eq 'HASH' ? { usedPercent => $l->{used_percentage}, resetsAt => $l->{resets_at} } : undef }
my $snap = {
  capturedAt => time * 1000,
  model => { id => ref $d->{model} eq 'HASH' ? $d->{model}{id} : undef },
  rateLimits => { fiveHour => lim($rl->{five_hour}), sevenDay => lim($rl->{seven_day}) },
};
my $f = "$ENV{HOME}/.claude/herdr-status.json";
if (open my $w, '>', "$f.tmp") { print $w encode_json($snap); close $w and rename "$f.tmp", $f }
