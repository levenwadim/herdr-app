# Which Claude Code sessions mention a word, searching the text index (index.pl).
# Arg 1: the .idx folder. Then one arg per word: its spellings joined by "|" (JS made the Cyrillic
# cases; perl's lc only folds ASCII, so text is searched as bytes).
# Prints "<word index> \t <session id> \t <before> \t <match> \t <after>" per hit (a snippet).
use strict; use Encode ();
binmode STDOUT, ':utf8';
my $dir = shift;
my @w = map { [split /\|/, $_] } @ARGV;
sub text { my ($s, $left) = @_; $s =~ s/^[\x80-\xBF]+// if $left; $s =~ s/\s+/ /g; Encode::decode('UTF-8', $s, Encode::FB_QUIET); }
for my $f (glob("$dir/*.txt")) {
  open(my $h, '<:raw', $f) or next;
  local $/; my $d = <$h>; close $h;
  my $l = lc $d;
  my ($id) = $f =~ m{([^/]+)\.txt$};
  for my $i (0 .. $#w) {
    for my $v (@{$w[$i]}) {
      my $p = index($l, $v); next if $p < 0;
      my $b = $p > 24 ? $p - 24 : 0;
      my ($pre, $hit, $post) = (text(substr($d, $b, $p - $b), 1), text(substr($d, $p, length $v)), text(substr($d, $p + length $v, 120)));
      print join("\t", $i, $id, $pre, $hit, $post), "\n"; last;
    }
  }
}
