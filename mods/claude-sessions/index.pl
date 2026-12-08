# Text index of Claude Code sessions: .idx/<session id>.txt holds the readable strings of the
# transcript (message text, tool results, tool input), not ids, hashes, base64 or thinking.
# A file is rebuilt only when the session's mtime differs from the index file's; one whose transcript is gone is deleted.
use strict;
my $dir = shift;
mkdir $dir;
my ($n, %live) = (0);
for my $f (glob("$ENV{HOME}/.claude/projects/*/*.jsonl")) {
  my $m = (stat $f)[9] // next;
  my ($id) = $f =~ m{([^/]+)\.jsonl$};
  $live{$id} = 1;
  my $o = "$dir/$id.txt";
  next if ((stat $o)[9] // 0) == $m;
  open(my $h, '<:raw', $f) or next;
  my $out = '';
  while (my $l = <$h>) {
    my $at = index($l, '"message":{"role":"');
    next if $at < 0;
    pos($l) = $at;
    while ($l =~ /"(?:text|content)":"([^"\\]*(?:\\.[^"\\]*)*)"/g) {
      my $s = substr($1, 0, 20000);
      $s =~ s/\\([nrt])/ /g; $s =~ s/\\(.)/$1/g;
      $out .= "$s\n";
    }
  }
  close $h;
  open(my $w, '>:raw', "$o.tmp") or next;
  print $w $out; close $w;
  utime $m, $m, "$o.tmp"; rename "$o.tmp", $o; $n++;
}
# Only when transcripts were found at all: an unreadable ~/.claude must not empty the index.
if (%live) { for my $o (glob("$dir/*.txt")) { my ($id) = $o =~ m{([^/]+)\.txt$}; unlink $o unless $live{$id}; } }
print "$n\n";
