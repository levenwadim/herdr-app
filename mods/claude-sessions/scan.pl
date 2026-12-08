# One line per Claude Code session in ~/.claude/projects:
# file \t mtime \t cwd \t customTitle \t aiTitle \t lastPrompt  (JSON string bodies, still escaped)
# Perl, not grep: macOS grep takes ~10 s on a gigabyte of history, this ~2 s.
# Arg 1: a cache file of the last output; only files whose mtime changed are read again.
my $cache = shift;
my %old;
if ($cache && open(my $c, '<', $cache)) {
  while (my $l = <$c>) { chomp $l; my @r = split /\t/, $l, -1; $old{$r[0]} = [$r[1], $l] if @r == 6; }
}
my @out;
for my $f (glob("$ENV{HOME}/.claude/projects/*/*.jsonl")) {
  my $m = (stat $f)[9] // next;
  if ($old{$f} && $old{$f}[0] == $m) { push @out, $old{$f}[1]; next; }
  open(my $h, '<', $f) or next;
  my ($cwd, %t);
  while (my $l = <$h>) {
    $cwd //= $1 if index($l, '"cwd":"') >= 0 && $l =~ /"cwd":"((?:[^"\\]|\\.)*)"/;
    next if index($l, '{"type":"') != 0;
    $t{$1} = substr($2, 0, 2000) if $l =~ /^\{"type":"(?:ai-title|custom-title|last-prompt)","(aiTitle|customTitle|lastPrompt)":"((?:[^"\\]|\\.)*)"/;
  }
  push @out, join("\t", $f, $m, $cwd // '', map { $t{$_} // '' } qw(customTitle aiTitle lastPrompt));
}
print "$_\n" for @out;
if ($cache && open(my $w, '>', "$cache.tmp")) {
  print $w "$_\n" for @out;
  close $w and rename "$cache.tmp", $cache;
}
