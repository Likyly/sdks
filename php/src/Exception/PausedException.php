<?php

declare(strict_types=1);

namespace Likyly\Exception;

/**
 * LIKYLY failed moments ago: the circuit breaker is open and recommendations and events are not sent
 * for a short pause (see LikylyClient's $pauseSeconds). No request was made.
 */
class PausedException extends LikylyException
{
}
